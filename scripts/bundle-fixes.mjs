/**
 * Rewrites applied while bundling, for dependencies that read their own package files when they load.
 *
 * Inside the single executable there is no node_modules folder: a module that looks for its package.json at start-up
 * finds nothing and stops the collector. node-opcua 2.187 did this in two places (2026-10-18: the OPC UA readers failed
 * on the factory PC while the source-level tests passed); this file rewrote both from 1.3.2.
 *
 * The list is empty from 1.3.3: node-opcua 2.189.0 reads no file beside the code when it loads (node-opcua#1922, fix
 * 241026e). The mechanism stays so that a future dependency release that reads its files again can be patched with one
 * entry while upstream fixes it. Each fix names the file, the exact text and what replaces it; the text must occur
 * exactly once. Whether a fix is needed at all is decided by the OPC UA check in pack.mjs (scripts/opcua-smoke.mjs, run
 * from an empty folder), which refuses the package when the bundled reader cannot read a server.
 */
/** @typedef {{ file: string, find: string, replace: (moduleId: string) => string, why: string }} BundleFix */

/**
 * Empty from 1.3.3 — node-opcua 2.189.0 needs no rewrite. 1.3.2 rewrote, for node-opcua 2.187.31:
 *  - node-opcua-server/dist/opcua_server.js: the server's version read from ../package.json when it loads
 *  - node-opcua-address-space/distHelpers/get_address_space_fixture.js: the package-root lookup of a test helper
 * @type {BundleFix[]}
 */
export const BUNDLE_FIXES = [];

const normalize = (id) => id.replaceAll('\\', '/');

/** rolldown plugin applying BUNDLE_FIXES; `applied` lists the fixes that matched in this build */
export function bundleFixes(fixes = BUNDLE_FIXES) {
  const applied = [];
  return {
    applied,
    plugin: {
      name: 'vexplor-edge-bundle-fixes',
      transform(code, id) {
        const path = normalize(id);
        const fix = fixes.find((entry) => path.endsWith(`/node_modules/${entry.file}`));
        if (!fix) return null;
        // CRLF checkouts (Windows) would hide the text
        const text = code.replaceAll('\r\n', '\n');
        const count = text.split(fix.find).length - 1;
        if (count === 0) return null;
        if (count !== 1) throw new Error(`${fix.file}: the text to rewrite occurs ${count} times, expected 1`);
        applied.push(fix.file);
        // A function, so a `$` in the replacement is not read as a pattern
        return { code: text.replace(fix.find, () => fix.replace(id)), map: null };
      },
    },
  };
}
