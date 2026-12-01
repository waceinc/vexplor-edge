/**
 * MQTT value path (1.4.0 — AAS Studio 2.13.0). A gateway that sends all its registers as one JSON message on one topic
 * feeds one tag per value: each tag's `fields.vxp_payloadPath` says which value. The shapes are the expected Teltonika
 * "Data to Server" ones; the real shape is still to be seen on a device.
 */
import { MqttTestBroker } from '@aas/fieldbus';
import { afterEach, describe, expect, it } from 'vitest';
import { openReader, readGroup, sourceOf, type ReadListInterface, type ReadListTag } from '../src/readers.js';

const opcua = { pkiDir: 'unused', trustFirstUse: false };
const TOPIC = 'wace/trb246/modbus';

function gateway(endpoint: string, path: (n: number) => string, type = 'integer'): ReadListInterface {
  const tags: ReadListTag[] = [0, 1, 2, 3, 4].map((n) => ({
    tagId: `tag_hr${n + 1}`,
    propertyName: `HR${n + 1}`,
    address: TOPIC,
    type,
    fields: { mqv_controlPacket: 'subscribe', vxp_payloadPath: path(n) },
  }));
  tags.push({ tagId: 'tag_raw', propertyName: 'RawJson', address: TOPIC, type: 'string', fields: { mqv_controlPacket: 'subscribe' } });
  return { interfaceId: 'pkg_1:InterfaceTemplateForMQTT', interfaceName: 'InterfaceTemplateForMQTT', protocol: 'MQTT', endpoint, security: { mode: 'None' }, intervalMs: 1000, tags };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 300));

describe('MQTT value path', () => {
  let broker: MqttTestBroker | undefined;
  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  it('asks the reader for topic#payload=path only for MQTT tags that name a path', () => {
    const iface = gateway('mqtt://h', (n) => `data[${n}]`);
    expect(iface.tags.map((tag) => sourceOf(tag, 'MQTT'))).toEqual([0, 1, 2, 3, 4].map((n) => `${TOPIC}#payload=data[${n}]`).concat(TOPIC));
    expect(sourceOf(iface.tags[0]!)).toBe(TOPIC); // no protocol given: the address, as before 1.4.0
    expect(sourceOf({ ...iface.tags[0]!, address: 'ns=1;s=A' }, 'OPCUA')).toBe('ns=1;s=A');
  });

  for (const [shape, body, path] of [
    ['a record whose data is text', '[{"TS":"1764660000","ID":"1","data":"101 202 303 404 505"}]', (n: number) => `[-1].data[${n}]`],
    ['an object whose data is an array', '{"ts":1764660000,"data":[101,202,303,404,505]}', (n: number) => `data[${n}]`],
    ['a batch, the newest record last', '[{"data":[1,2,3,4,5]},{"data":[101,202,303,404,505]}]', (n: number) => `[-1].data[${n}]`],
  ] as const) {
    it(`${shape}: one topic, five integer samples and the whole body`, async () => {
      broker = new MqttTestBroker();
      const port = await broker.listen();
      broker.publish(TOPIC, body, true);
      const iface = gateway(`mqtt://127.0.0.1:${port}`, path);
      const reader = await openReader(iface, { credentials: new Map(), opcua });
      try {
        await settle();
        const samples = await readGroup(reader, iface.tags, () => new Date('2026-12-02T00:00:00Z'), iface.protocol);
        expect(Object.fromEntries(samples.map((s) => [s.tagId, s.value]))).toEqual({ tag_hr1: 101, tag_hr2: 202, tag_hr3: 303, tag_hr4: 404, tag_hr5: 505, tag_raw: body });
        expect(samples.every((s) => s.error === undefined)).toBe(true);
      } finally {
        await reader.close();
      }
    });
  }

  it('a short or broken message gives an error sample with the reason, never 0 or an empty string', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    const iface = gateway(`mqtt://127.0.0.1:${port}`, (n) => `data[${n}]`);
    const reader = await openReader(iface, { credentials: new Map(), opcua });
    try {
      broker.publish(TOPIC, '{"data":[7,8]}');
      await settle();
      const short = await readGroup(reader, iface.tags, () => new Date(), iface.protocol);
      expect(short.filter((s) => s.error === undefined).map((s) => [s.tagId, s.value])).toEqual([['tag_hr1', 7], ['tag_hr2', 8], ['tag_raw', '{"data":[7,8]}']]);
      const missing = short.filter((s) => s.error !== undefined);
      expect(missing.map((s) => [s.tagId, s.value])).toEqual([['tag_hr3', null], ['tag_hr4', null], ['tag_hr5', null]]);
      expect(missing[0]!.error).toBe('값 없음 — 받은 본문에 data[2] 이(가) 없습니다(경로 data[2]).');

      broker.publish(TOPIC, '{"data":[1,2');
      await settle();
      const broken = await readGroup(reader, iface.tags, () => new Date(), iface.protocol);
      expect(broken.filter((s) => s.error !== undefined)).toHaveLength(5);
    } finally {
      await reader.close();
    }
  });

  it('a number in text is a number for integer and float tags only — "12.5" for an integer tag is sent as text', async () => {
    broker = new MqttTestBroker();
    const port = await broker.listen();
    broker.publish(TOPIC, '{"data":"12 12.5 7 8 9"}', true);
    const ints = gateway(`mqtt://127.0.0.1:${port}`, (n) => `data[${n}]`);
    const reader = await openReader(ints, { credentials: new Map(), opcua });
    try {
      await settle();
      const asInteger = await readGroup(reader, ints.tags.slice(0, 2), () => new Date(), 'MQTT');
      expect(asInteger.map((s) => s.value)).toEqual([12, '12.5']);
      const floats = gateway(ints.endpoint, (n) => `data[${n}]`, 'float');
      expect((await readGroup(reader, floats.tags.slice(0, 2), () => new Date(), 'MQTT')).map((s) => s.value)).toEqual([12, 12.5]);
      const text = gateway(ints.endpoint, (n) => `data[${n}]`, 'string');
      expect((await readGroup(reader, text.tags.slice(0, 2), () => new Date(), 'MQTT')).map((s) => s.value)).toEqual(['12', '12.5']);
    } finally {
      await reader.close();
    }
  });
});
