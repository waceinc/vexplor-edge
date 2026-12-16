/**
 * A login is used only for the address it belongs to (1.6.0). The credentials file names each login by the equipment
 * address (docs/install.md §4); before 1.6.0 the collector took the login the read list named by `credentialRef` and
 * sent it to whatever `endpoint` the same entry gave — a read list from a compromised server could have the PC send a
 * PLC password to another host. Now the two must be the same address, or the entry lists the address in `endpoints`.
 *
 * Also here: OPC UA security modes are checked (only None, Sign, SignAndEncrypt; `opcua.minimumMode`), a password is not
 * sent over an unsecured OPC UA channel unless `opcua.allowPasswordOverNone`, MQTT logins go to the reader apart from the
 * address (`MqttReader.connect(…, { user })`), and a broken credentials or settings file never shows its text in the log.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as fieldbus from '@aas/fieldbus';
import { MqttTestBroker } from '@aas/fieldbus';
import * as opcuaModule from '@aas/opcua';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadCredentials, parseEdgeConfig } from '../src/config.js';
import { openReader, type OpenOptions, type ReadListInterface } from '../src/readers.js';

const made: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'edge-cred-'));
  made.push(dir);
  return dir;
};
// A certificate store in a temporary folder — an OPC UA connect, if one ever happened, would make it there
const opcua = { pkiDir: join(scratch(), 'pki'), trustFirstUse: false };
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const login = { userName: 'edge', password: 'p@ss:/word' };

function iface(protocol: 'MQTT' | 'OPCUA', endpoint: string, security: ReadListInterface['security']): ReadListInterface {
  return {
    interfaceId: `pkg_1:${protocol}`,
    interfaceName: protocol,
    protocol,
    endpoint,
    security,
    intervalMs: 1000,
    tags: [{ tagId: 'tag_1', propertyName: 'Temperature', address: protocol === 'MQTT' ? 'plant/m1/temp' : 'ns=2;s=T', type: 'float', fields: { mqv_controlPacket: 'subscribe' } }],
  };
}

/** A TCP listener that only counts connections — what another host would see */
async function listener(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let count = 0;
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    count += 1;
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    connections: () => count,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

describe('a login goes only to its own address', () => {
  it('MQTT: a credentialRef for another address opens nothing and sends no CONNECT', async () => {
    const other = await listener();
    try {
      const credentials = new Map([['mqtt://10.0.0.7:1883', login]]);
      const listed = iface('MQTT', `mqtt://127.0.0.1:${other.port}`, { mode: 'None', credentialRef: 'mqtt://10.0.0.7:1883' });
      await expect(openReader(listed, { credentials, opcua })).rejects.toThrow(/credential mqtt:\/\/10\.0\.0\.7:1883 is for another address/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(other.connections()).toBe(0);
    } finally {
      await other.close();
    }
  }, 15_000);

  it('OPC UA: a credentialRef for another address is refused before connecting', async () => {
    const connect = vi.spyOn(opcuaModule.OpcUaReader, 'connect');
    const credentials = new Map([['opc.tcp://10.0.0.5:4840', login]]);
    const listed = iface('OPCUA', 'opc.tcp://203.0.113.9:4840', { mode: 'SignAndEncrypt', policy: 'Basic256Sha256', credentialRef: 'opc.tcp://10.0.0.5:4840' });
    await expect(openReader(listed, { credentials, opcua })).rejects.toThrow(/is for another address/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('a trailing slash, letter case and a default port written or left out are the same address', async () => {
    broker = new MqttTestBroker({ username: login.userName, password: login.password });
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '36.6', true);
    const credentials = new Map([[`MQTT://127.0.0.1:${port}/`, login]]);
    const reader = await openReader(iface('MQTT', `mqtt://127.0.0.1:${port}`, { mode: 'None', credentialRef: `MQTT://127.0.0.1:${port}/` }), { credentials, opcua });
    await reader.close();
    const connect = vi.spyOn(opcuaModule.OpcUaReader, 'connect').mockResolvedValue({ base: '', read: async () => [], close: async () => undefined } as never);
    const opc = new Map([['opc.tcp://PLC-1.Plant.local', login]]);
    await openReader(iface('OPCUA', 'opc.tcp://plc-1.plant.local:4840/', { mode: 'Sign', credentialRef: 'opc.tcp://PLC-1.Plant.local' }), { credentials: opc, opcua });
    expect(connect).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('a named login (not an address) is used only for the addresses its "endpoints" list', async () => {
    broker = new MqttTestBroker({ username: login.userName, password: login.password });
    const port = await broker.listen();
    broker.publish('plant/m1/temp', '36.6', true);
    const file = join(scratch(), 'credentials.json');
    writeFileSync(file, JSON.stringify({ 'line1-broker': { ...login, endpoints: [`mqtt://127.0.0.1:${port}`] }, 'no-address': login }));
    const credentials = loadCredentials(file);
    const reader = await openReader(iface('MQTT', `mqtt://127.0.0.1:${port}`, { mode: 'None', credentialRef: 'line1-broker' }), { credentials, opcua });
    try {
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect((await reader.read(['plant/m1/temp']))[0]!.value).toBe(36.6);
    } finally {
      await reader.close();
    }
    await expect(openReader(iface('MQTT', `mqtt://127.0.0.1:${port}`, { mode: 'None', credentialRef: 'no-address' }), { credentials, opcua })).rejects.toThrow(/is for another address/);
  }, 15_000);

  it('MQTT: the login goes to the reader apart from the address', async () => {
    broker = new MqttTestBroker({ username: login.userName, password: login.password });
    const port = await broker.listen();
    const connect = vi.spyOn(fieldbus.MqttReader, 'connect');
    const endpoint = `mqtt://127.0.0.1:${port}`;
    const reader = await openReader(iface('MQTT', endpoint, { mode: 'None', credentialRef: endpoint }), { credentials: new Map([[endpoint, login]]), opcua });
    await reader.close();
    const [descriptor, options] = connect.mock.calls[0]!;
    expect(descriptor.base).toBe(endpoint);
    expect(options?.user).toEqual(login);
  }, 15_000);
});

let broker: MqttTestBroker | undefined;
afterEach(async () => {
  await broker?.close();
  broker = undefined;
});

describe('OPC UA security mode', () => {
  const fake = (): void => {
    vi.spyOn(opcuaModule.OpcUaReader, 'connect').mockResolvedValue({ base: '', read: async () => [], close: async () => undefined } as never);
  };
  const open = (security: ReadListInterface['security'], options: Partial<OpenOptions['opcua']> = {}, credentials = new Map<string, typeof login>()) =>
    openReader(iface('OPCUA', 'opc.tcp://10.0.0.5:4840', security), { credentials, opcua: { ...opcua, ...options } });

  it('only None, Sign and SignAndEncrypt open', async () => {
    fake();
    for (const mode of ['sign', 'SIGN', 'Encrypt', '']) await expect(open({ mode })).rejects.toThrow(/OPC UA security mode/);
    for (const mode of ['None', 'Sign', 'SignAndEncrypt']) await expect(open({ mode })).resolves.toBeDefined();
  });

  it('opcua.minimumMode refuses a weaker list', async () => {
    fake();
    await expect(open({ mode: 'None' }, { minimumMode: 'Sign' })).rejects.toThrow(/weaker than opcua\.minimumMode Sign/);
    await expect(open({ mode: 'Sign' }, { minimumMode: 'SignAndEncrypt' })).rejects.toThrow(/minimumMode/);
    await expect(open({ mode: 'SignAndEncrypt' }, { minimumMode: 'Sign' })).resolves.toBeDefined();
  });

  it('a password over mode None only with opcua.allowPasswordOverNone', async () => {
    fake();
    const credentials = new Map([['opc.tcp://10.0.0.5:4840', login]]);
    await expect(open({ mode: 'None', credentialRef: 'opc.tcp://10.0.0.5:4840' }, {}, credentials)).rejects.toThrow(/allowPasswordOverNone/);
    await expect(open({ mode: 'None', credentialRef: 'opc.tcp://10.0.0.5:4840' }, { allowPasswordOverNone: true }, credentials)).resolves.toBeDefined();
    await expect(open({ mode: 'None' })).resolves.toBeDefined();
  });
});

describe('broken files never show their text', () => {
  it('a credentials file that is not JSON names the line and column, not the password', () => {
    const file = join(scratch(), 'credentials.json');
    writeFileSync(file, '{\n  "plc": { "userName": "op", "password": Sup3rS3cret }\n}');
    let message = '';
    try {
      loadCredentials(file);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/not valid JSON at line 2, column \d+/);
    expect(message).not.toMatch(/Sup3r|S3cre|assword/);
  });

  it('a settings file that is not JSON names the line and column, not its content', () => {
    expect(() => parseEdgeConfig('{"server": "https://a.example", "proxy": http://u:Pr0xyPw@proxy:3128 }', 'edge.json')).toThrow(/edge\.json: not valid JSON at line 1, column \d+$/);
    try {
      parseEdgeConfig('{"server": "https://a.example", "proxy": http://u:Pr0xyPw@proxy:3128 }', 'edge.json');
    } catch (error) {
      expect((error as Error).message).not.toMatch(/Pr0xy/);
    }
  });

  it('new settings are checked: opcua.minimumMode, opcua.allowPasswordOverNone, minIntervalMs, endpoints', () => {
    const base = { server: 'https://a.example', stateDir: '/tmp/x' };
    const config = parseEdgeConfig(JSON.stringify(base), '/etc/edge.json');
    expect(config.opcua.minimumMode).toBe('None');
    expect(config.opcua.allowPasswordOverNone).toBe(false);
    expect(config.minIntervalMs).toBe(100);
    expect(parseEdgeConfig(JSON.stringify({ ...base, minIntervalMs: 500, opcua: { minimumMode: 'Sign', allowPasswordOverNone: true } }), '/etc/edge.json')).toMatchObject({ minIntervalMs: 500, opcua: { minimumMode: 'Sign', allowPasswordOverNone: true } });
    expect(() => parseEdgeConfig(JSON.stringify({ ...base, opcua: { minimumMode: 'sign' } }), 'e.json')).toThrow(/opcua\.minimumMode/);
    expect(() => parseEdgeConfig(JSON.stringify({ ...base, minIntervalMs: 0 }), 'e.json')).toThrow(/minIntervalMs/);
    expect(() => parseEdgeConfig(JSON.stringify({ ...base, opcua: { allowPasswordOverNone: 'yes' } }), 'e.json')).toThrow(/allowPasswordOverNone/);
    const file = join(scratch(), 'credentials.json');
    writeFileSync(file, JSON.stringify({ a: { ...login, endpoints: 'mqtt://x' } }));
    expect(() => loadCredentials(file)).toThrow(/endpoints/);
  });
});
