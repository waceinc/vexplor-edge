/**
 * The rewrite mechanism pack.mjs applies while bundling (scripts/bundle-fixes.mjs). The list is empty from 1.3.3 —
 * node-opcua 2.189.0 reads no file beside the code when it loads — so these tests hold the mechanism with a sample fix.
 * The end-to-end check — the bundled reader reading an OPC UA server from an empty folder — runs inside pack.mjs.
 */
import { describe, expect, it } from 'vitest';

import { BUNDLE_FIXES, bundleFixes } from '../scripts/bundle-fixes.mjs';

const at = (file: string) => `/build/node_modules/${file}`;
const FILE = 'some-package/dist/load.js';
const SAMPLE = { file: FILE, find: 'const root = findPackageRoot(here);', replace: () => 'const root = here;', why: 'test' };

describe('bundle fixes', () => {
  it('needs no rewrite for the dependencies of this release', () => {
    expect(BUNDLE_FIXES).toEqual([]);
    const { plugin, applied } = bundleFixes();
    expect(plugin.transform('const packageRoot = findPackageRoot(here);', at('node-opcua-address-space/distHelpers/get_address_space_fixture.js'))).toBeNull();
    expect(applied).toEqual([]);
  });

  it('replaces the text of a listed file', () => {
    const { plugin, applied } = bundleFixes([SAMPLE]);
    const result = plugin.transform(`const here = import.meta.dirname;\n${SAMPLE.find}\n`, at(FILE));
    expect(result?.code).toContain('const root = here;');
    expect(result?.code).not.toContain('findPackageRoot(here)');
    expect(applied).toEqual([FILE]);
  });

  it('accepts the text in a CRLF checkout', () => {
    const { plugin } = bundleFixes([SAMPLE]);
    expect(plugin.transform(`a;\r\n${SAMPLE.find}\r\n`, at(FILE))).not.toBeNull();
  });

  it('leaves files without the text alone — a newer release may not need the fix', () => {
    const { plugin, applied } = bundleFixes([SAMPLE]);
    expect(plugin.transform('const root = "fixed upstream";', at(FILE))).toBeNull();
    expect(plugin.transform('anything', at('other-package/dist/index.js'))).toBeNull();
    expect(applied).toEqual([]);
  });

  it('refuses text that occurs more than once', () => {
    const { plugin } = bundleFixes([SAMPLE]);
    expect(() => plugin.transform(`${SAMPLE.find}\n${SAMPLE.find}\n`, at(FILE))).toThrow(/occurs 2 times/);
  });

  it('writes a literal into the replacement, not a pattern', () => {
    const { plugin } = bundleFixes([{ file: 'x/y.js', find: 'FIND', replace: () => "'$&'", why: 'test' }]);
    expect(plugin.transform('a FIND b', at('x/y.js'))?.code).toBe("a '$&' b");
  });
});
