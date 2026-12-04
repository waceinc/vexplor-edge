/**
 * Contract §2.1 — the ML-DSA-65 second signature: the key made at first start, the X-Edge-Signature-PQ header over the
 * same seven lines, the key sent at registration, and what the server's answer says about it.
 */
import { createPublicKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { EdgeAgent } from '../src/agent.js';
import { parseEdgeConfig } from '../src/config.js';
import { EdgeHttp, signedText, signerOf } from '../src/http.js';
import { identityPath, loadOrCreateIdentity, makeMlDsaKey } from '../src/identity.js';

const made: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-pq-'));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** ML-DSA arrived in Node 24.7 — the bundled runtime (24.22.3) has it; the Node 22 CI leg does not */
const HAS_MLDSA = makeMlDsaKey() !== undefined;

const mlDsaPublic = (pub: string): KeyObject => createPublicKey({ key: { kty: 'AKP', alg: 'ML-DSA-65', pub }, format: 'jwk' } as unknown as Parameters<typeof createPublicKey>[0]);
const ed25519Public = (raw: string): KeyObject =>
  createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw, 'base64url')]), format: 'der', type: 'spki' });

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

async function withServer(answer: (seen: Seen) => { status: number; body: unknown }, run: (base: string, seen: Seen[]) => Promise<void>): Promise<void> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const one = { method: request.method ?? '', url: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks) };
      seen.push(one);
      const { status, body } = answer(one);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
  } finally {
    server.close();
  }
}

/** Both signatures of one request, checked against the seven lines the server rebuilds */
function check(one: Seen, device: string, edPub: string, mlPub?: string): { ed: boolean; pq: boolean | undefined } {
  const text = Buffer.from(signedText(one.method, one.url, Number(one.headers['x-edge-timestamp']), String(one.headers['x-edge-nonce']), device, one.body));
  const ed = String(one.headers['x-edge-signature']).replace(/^ed25519=/, '');
  const pqHeader = one.headers['x-edge-signature-pq'];
  return {
    ed: verify(null, text, ed25519Public(edPub), Buffer.from(ed, 'base64url')),
    pq: pqHeader === undefined || mlPub === undefined ? undefined : verify(null, text, mlDsaPublic(mlPub), Buffer.from(String(pqHeader).replace(/^ml-dsa-65=/, ''), 'base64url')),
  };
}

describe('the ML-DSA-65 key (contract §2.1)', () => {
  it.skipIf(!HAS_MLDSA)('this runtime makes one: a 1952-byte public key', () => {
    const key = makeMlDsaKey();
    expect(key).toBeDefined();
    expect(Buffer.from(key!.publicKeyMlDsa65!, 'base64url').length).toBe(1952);
  });

  it.skipIf(HAS_MLDSA)('a runtime without ML-DSA makes an Ed25519-only identity and sends no second signature', async () => {
    const identity = loadOrCreateIdentity(tempDir());
    expect(identity.publicKeyMlDsa65).toBeUndefined();
    await withServer(() => ({ status: 200, body: {} }), async (base, seen) => {
      await new EdgeHttp({ server: base }).request(signerOf('dev_22', identity.privateKeyPem, identity.privateKeyMlDsaPem), 'GET', '/edge/v1/read-list');
      expect(seen[0]!.headers['x-edge-signature']).toMatch(/^ed25519=/);
      expect(seen[0]!.headers['x-edge-signature-pq']).toBeUndefined();
    });
  });

  it.skipIf(!HAS_MLDSA)('a new identity has both keys', () => {
    const identity = loadOrCreateIdentity(tempDir());
    expect(Buffer.from(identity.publicKey, 'base64url').length).toBe(32);
    expect(identity.publicKeyMlDsa65).toBeDefined();
    expect(identity.privateKeyMlDsaPem).toContain('PRIVATE KEY');
  });

  it.skipIf(!HAS_MLDSA)('an identity that has not registered yet gains the key; a registered one never does (no key change in /1)', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const old = { publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url'), privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
    const fresh = tempDir();
    writeFileSync(identityPath(fresh), JSON.stringify(old));
    expect(loadOrCreateIdentity(fresh).publicKeyMlDsa65).toBeDefined();
    expect(loadOrCreateIdentity(fresh).publicKeyMlDsa65).toBe(loadOrCreateIdentity(fresh).publicKeyMlDsa65);
    const registered = tempDir();
    writeFileSync(identityPath(registered), JSON.stringify({ ...old, deviceId: 'dev_old' }));
    expect(loadOrCreateIdentity(registered).publicKeyMlDsa65).toBeUndefined();
  });
});

describe('X-Edge-Signature-PQ', () => {
  it.skipIf(!HAS_MLDSA)('signs the same seven lines as X-Edge-Signature, and both verify', async () => {
    const identity = loadOrCreateIdentity(tempDir());
    await withServer(() => ({ status: 200, body: {} }), async (base, seen) => {
      const http = new EdgeHttp({ server: base });
      await http.request(signerOf('dev_pq', identity.privateKeyPem, identity.privateKeyMlDsaPem), 'POST', '/edge/v1/batches', { schema: 'vexplor.edge.batch/1' });
      expect(String(seen[0]!.headers['x-edge-signature-pq'])).toMatch(/^ml-dsa-65=[A-Za-z0-9_-]+$/);
      expect(Buffer.from(String(seen[0]!.headers['x-edge-signature-pq']).slice('ml-dsa-65='.length), 'base64url').length).toBe(3309);
      expect(check(seen[0]!, 'dev_pq', identity.publicKey, identity.publicKeyMlDsa65)).toEqual({ ed: true, pq: true });
    });
  });

  it.skipIf(!HAS_MLDSA)('a changed body fails both signatures', async () => {
    const identity = loadOrCreateIdentity(tempDir());
    await withServer(() => ({ status: 200, body: {} }), async (base, seen) => {
      await new EdgeHttp({ server: base }).request(signerOf('dev_pq', identity.privateKeyPem, identity.privateKeyMlDsaPem), 'POST', '/edge/v1/batches', { seq: 1 });
      const forged = { ...seen[0]!, body: Buffer.from('{"seq":2}') };
      expect(check(forged, 'dev_pq', identity.publicKey, identity.publicKeyMlDsa65)).toEqual({ ed: false, pq: false });
    });
  });

  it('a device without the key sends Ed25519 only, as before', async () => {
    const { privateKey } = generateKeyPairSync('ed25519');
    await withServer(() => ({ status: 200, body: {} }), async (base, seen) => {
      await new EdgeHttp({ server: base }).request(signerOf('dev_old', privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()), 'GET', '/edge/v1/read-list');
      expect(seen[0]!.headers['x-edge-signature']).toMatch(/^ed25519=/);
      expect(seen[0]!.headers['x-edge-signature-pq']).toBeUndefined();
    });
  });
});

describe('registration', () => {
  const register = async (signatures: unknown): Promise<{ agent: EdgeAgent; seen: Seen[] }> => {
    let result: { agent: EdgeAgent; seen: Seen[] } | undefined;
    await withServer(
      () => ({ status: 201, body: { deviceId: 'dev_new', registeredAt: '2026-12-05T00:00:00.000Z', server: { tool: 'test', version: '0', contract: 'vexplor.edge/1', ...(signatures === undefined ? {} : { signatures }) } } }),
      async (base, seen) => {
        const config = parseEdgeConfig(JSON.stringify({ server: base, stateDir: tempDir() }), join(tmpdir(), 'edge.json'));
        const agent = new EdgeAgent({ config, credentials: new Map() });
        await agent.register('CODE-1');
        result = { agent, seen };
      },
    );
    return result!;
  };

  it.skipIf(!HAS_MLDSA)('sends publicKeyMlDsa65, signs the register request with both keys, and keeps what the server checks', async () => {
    const { agent, seen } = await register(['ed25519', 'ml-dsa-65']);
    const body = JSON.parse(seen[0]!.body.toString('utf8')) as { publicKey: string; publicKeyMlDsa65?: string };
    expect(body.publicKeyMlDsa65).toBe(agent.identity.publicKeyMlDsa65);
    expect(check(seen[0]!, 'register', body.publicKey, body.publicKeyMlDsa65)).toEqual({ ed: true, pq: true });
    expect(agent.identity.serverSignatures).toEqual(['ed25519', 'ml-dsa-65']);
  });

  it('a server that leaves server.signatures out is read as Ed25519 only', async () => {
    const { agent } = await register(undefined);
    expect(agent.identity.serverSignatures).toEqual(['ed25519']);
  });
});
