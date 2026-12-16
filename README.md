**English** · [한국어](README.ko.md)

# VEXPLOR Edge

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23485164.svg)](https://doi.org/10.5281/zenodo.23485164)

**The remote collector you put on one factory PC. It reads only the machine values a person approved and sends them
out over HTTPS — outbound only.** Nothing connects into the factory, there is no remote stop, and it never writes to a
PLC.

![The "Remote collectors" screen of VEXPLOR AAS Studio — one command line and the connected collectors](docs/images/connect-en.png)

## One-click connect

Start on the server — VEXPLOR AAS Studio 2.7.0 or later — under **Settings → Remote collectors**.

1. **"+ Connect a collector"** — check the server address and the list it will read (machines, tags), then press
   "Make the connect command". With "Approve this list so it reads at once" ticked, that press is the approval too.
2. **Paste the one line it shows on the factory PC** — the screen has a Linux and a Windows tab.

   Linux, in a terminal:

   ```bash
   curl -fsSL https://github.com/waceinc/vexplor-edge/releases/latest/download/get.sh | sudo sh -s -- --server https://aas.example.com --code 7KQ4-M2XD-9PRT
   ```

   Windows (1.2.0 and later), in a Command Prompt or PowerShell opened with "Run as administrator":

   ```bat
   powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor 3072; & ([scriptblock]::Create((irm https://github.com/waceinc/vexplor-edge/releases/latest/download/get.ps1))) -Server https://aas.example.com -Code 7KQ4-M2XD-9PRT"
   ```

   It downloads the package for the PC, checks it against the release's `SHA256SUMS`, then installs, registers and
   starts the service in one go.
3. **Done when the screen shows "Receiving".** Values appear by themselves in "Collect" for that machine file.

The code works once, for 24 hours. The screen waits for the factory PC and shows its name the moment it connects. The
same screen then shows the last batch, the values received and the machine connections, and pauses, resumes or revokes.

## When to use it

| Where the server is | What reads the machines |
|---|---|
| On the machines' network (a server in the factory) | The collector inside the AAS Studio server — you do not need this program |
| Outside the factory (cloud, head office) | **VEXPLOR Edge** — one factory PC reads and sends out. The server cannot reach the machines, so "Load from equipment" does not work |
| Outside, connected to the factory network by VPN | The server reads them itself through the VPN — no need for this program |

Whatever reads the machines has to be on their network. Pictures of the three cases and what works in each: [user guide §1-2](docs/usage.md#1-2-the-three-cases-in-pictures).

What to collect — PLC addresses, register kinds, data types — is set in the collection link (AID) of the equipment file in
AAS Studio, not on the factory PC. What is set where, and how values travel: [user guide §3](docs/usage.md#3-equipment-links-and-collection--what-is-set-where-and-how-values-are-read).

Any server that follows the contract `vexplor.edge/1` receives it. VEXPLOR AAS Studio does today; VEXPLOR Logic Studio
Cloud receives the same contract too (opened to design-partner companies first, in order).

## What it does — and does not

| | |
|---|---|
| **Read only** | No code writes to a PLC or controller. It reads with the same code as the AAS Studio server's collector (OPC UA, Modbus TCP, MQTT, from 1.2.0 S7 and MC, and from 1.3.0 LS ELECTRIC XGT — [below](#protocols)) |
| **Outbound only** | It goes out to the server address on 443 (or the site proxy) and nowhere else. It opens no port; there is no way in |
| **Approved list only** | It reads only the tags in the list a person approved on the server. A changed list waits for a new approval |
| **Every request signed** | On registering it makes an Ed25519 key on the PC and signs every request. From 1.5.0 it adds a post-quantum ML-DSA-65 key and signs with both, where the server checks it. The private keys never leave the PC |
| **Nothing lost on an outage** | Batches wait on disk and go out in order when the server answers again (30 days by default); each is stored once |
| **Send changes only (optional)** | OPC UA subscriptions with a deadband. 6 tags, 1 s, 5 minutes measured: 283 KB → 88 KB |
| **No remote stop** | The server sends no commands. A revoked device stops sending by itself and keeps its queue |
| **No auto-install** | It can report a newer signed release; a person downloads and installs it |

## Protocols

| Protocol | Equipment | Port from this PC to the PLC | From |
|---|---|---|---|
| OPC UA | OPC UA servers (PLC, gateway, SCADA) | Usually 4840 | 1.0.0 |
| Modbus TCP | Modbus TCP servers | 502 | 1.0.0 |
| MQTT | MQTT brokers (the last value of a topic) | 1883 · 8883 (TLS) | 1.0.0 |
| **S7** | Siemens S7-300 · 400 · 1200 · 1500 — S7comm over ISO-on-TCP | **102** | 1.2.0 |
| **MC** | MELSEC Q · L · iQ-R · iQ-F — MC protocol, 3E frame, binary code | **The port set in the PLC's Ethernet settings** (no fixed number) | 1.2.0 |
| **XGT** | LS ELECTRIC XGK · XGI · XGR · XGB with an FEnet module — XGT dedicated protocol | **2004** | 1.3.0 |

S7 and MC are **VEXPLOR extension bindings, read only**: AID 1.1 has no binding for them, so AAS Studio (2.10.0 or
later) writes the address in the AID's standard places and marks the interface with its own binding IRI. Only reading
frames exist in the code (S7 Read Var, MC Batch Read). The frames are tested against test servers built from the
published formats (RFC 1006, ISO 8073, the MELSEC communication protocol reference).
S7-1200 / 1500 need "Permit access with PUT/GET" on the CPU and "Optimized block access" off on each DB read. An older
collector (1.1.0 or earlier) given an S7 or MC interface does not read it and reports why in its status
(`S7 is not read by this edge yet`); its other machines keep being read.

XGT is the same kind of extension, built from LS ELECTRIC's published "XGT FEnet I/F Module User's Manual" (V2.30,
chapter 8) and tested against a test server that follows it — only the read request (instruction 0x0054) is built.
It needs AAS Studio 2.11.0 or later to write the read list. In XG5000, the FEnet module's driver must be the **XGT server**
(TCP 2004) and, if its host table is on, this PC's address must be in it ([usage §3-3](docs/usage.md)).
The largest open point: the manuals do not say in which order the words of a value over several words (DINT, REAL,
LREAL …) are placed, and the collector reads the low word first — if INT and BOOL read right but REAL or DINT do not,
that is the reason. The full list of what the manuals leave open is in AAS Studio's usage guide §8 (XGT).

**Real PLCs: waiting for user reports.** S7, MC and XGT were built without a real PLC. If you read one, please tell us
what you saw with the [PLC field report](https://github.com/waceinc/vexplor-edge/issues/new?template=field_report.md) — maker, series, CPU, firmware, address, the value you expected and the
value read (or the reason it could not be read).

## Install

- **One click** — the line above (the screen fills in the server and the code).
- **By hand** — from [Releases](https://github.com/waceinc/vexplor-edge/releases) take
  `vexplor-edge-<version>-linux-x64.tar.gz` (or `linux-arm64`) and `SHA256SUMS`, check them, then
  `sudo ./install.sh --server … --code …`. On Windows `vexplor-edge-<version>-win-x64.zip`, then
  `powershell -ExecutionPolicy Bypass -File .\install.ps1 -Server … -Code …` as administrator.

| Supported | Service | From |
|---|---|---|
| Linux x64 · arm64 | systemd `vexplor-edge` | 1.0.0 |
| Windows x64 (Windows 10 / Server 2016 or later, Windows PowerShell 5.1) | Windows service `vexplor-edge` (WinSW), LocalService account, delayed automatic start, restarted after a failure | 1.2.0 |

Full guide: [docs/install.md](docs/install.md) · End to end: [docs/usage.md](docs/usage.md)

## Documents

- **[User guide](docs/usage.md)** — how equipment links and collection work (what is set where, OPC UA · Modbus TCP · MQTT
  · S7 · MC examples), from the first connection to approval, reading a collector's state, pause and
  revoke; the service, log and every configuration key on the factory PC; proxy, certificates, PLC passwords, sending
  changes only, upgrading and troubleshooting, with screen captures (19 sections)
- [Install and run](docs/install.md) — layouts (DMZ, equipment network), every destination it connects to, passwords
  and certificates, removal
- [Contract `vexplor.edge/1`](docs/contract.md) — register, read list, batches, signing, errors. JSON Schema in
  [`docs/schemas/`](docs/schemas/)

## Development

```bash
npm ci && npm run build && npm test          # unit tests
git clone https://github.com/waceinc/vexplor-aas ../vexplor-aas && (cd ../vexplor-aas && npm ci && npx tsc -b)
npm run test:interop                         # against a real AAS Studio server (AAS_DIR sets where)
npm run pack:release                         # Linux x64 · arm64 · Windows x64 packages + get.sh + get.ps1 + SHA256SUMS
```

The equipment readers come from VEXPLOR AAS Studio's release libraries (`@aas/collector`, `@aas/fieldbus`,
`@aas/opcua`), installed by release URL. How to release a version: [CONTRIBUTING.md](CONTRIBUTING.md).

## Versions

| VEXPLOR Edge | Contract | Servers | What changed |
|---|---|---|---|
| 1.6.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0, MQTT value paths 2.13.0 or later) · VEXPLOR Logic Studio 1.42.4 or later checks the second signature | **Logins bound to their address, server values checked, broken queue files set aside** — a login from `credentials.json` is used only when the read list entry's `endpoint` is the login's own address (scheme, host and port; letter case, a trailing slash and a default port make no difference); a login kept under a name lists its addresses in `"endpoints"`. OPC UA opens only with mode `None`, `Sign` or `SignAndEncrypt`, never weaker than `opcua.minimumMode` (default `None`), and sends a password over mode `None` only with `opcua.allowPasswordOverNone` — a PLC that takes a user login without channel security needs that setting before the update. The registration answer, the limits kept in `identity.json`, the read list and the batch answer are checked: `maxSamplesPerBatch` 1–50 000 and `pollSeconds` 5–3600 (the default otherwise), read intervals from `minIntervalMs` (default 100 ms) to a day, at most 1 000 interfaces and 50 000 tags; a value out of range is replaced with one log line, and a list of the wrong shape is refused while the list in use keeps reading. A queue file that is not a batch moves to `refused/` and is counted (`corruptBatches` in the status); sending goes on. `Retry-After` is read as seconds or an HTTP date and waited at most 15 minutes; one request ends within 60 s, and an answer over 1 MiB is cut off. A settings or credentials file that is not JSON is reported by line and column only. MQTT logins go to the reader apart from the address. The Windows installer makes Administrators the owner of the data folder and resets its rules on install and on `-Upgrade`. Update with the same one-line install |
| 1.5.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0, MQTT value paths 2.13.0 or later) · VEXPLOR Logic Studio 1.42.4 or later checks the second signature | **Post-quantum second signature (ML-DSA-65)** — a collector that registers from now on makes a second key, ML-DSA-65 (FIPS 204), next to its Ed25519 key, sends its public key at registration (`publicKeyMlDsa65`) and signs every request with both (`X-Edge-Signature-PQ`, contract §2.1). A server that checks it answers `server.signatures` with `ml-dsa-65`, and from then on refuses a request whose second signature is missing or wrong; a server that does not know it ignores both and checks Ed25519 as before. `register` says which signatures the server checks. A collector that registered before keeps Ed25519 only — the contract has no key change, so it gains the second key only by registering again with a new code. Built into the packaged Node.js 24.22.3; no new library. Update with the same one-line install |
| 1.4.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0, MQTT value paths 2.13.0 or later) | **MQTT value path — several tags from one JSON message** — an MQTT tag whose read list entry names a value path (`fields.vxp_payloadPath`, AAS Studio 2.13.0) takes that value from the message on its topic: `data[0]`, `data.hr1`, `[-1].data[0]`. A gateway that sends all its registers as one JSON message (Teltonika "Data to Server" and the like) feeds one tag per value without a converter script. A number in text is sent as a number for integer and float tags only; a path that finds nothing is sent as an error with the reason, never 0. Tags without a path are read as before. Built on the AAS Studio 2.13.0 libraries (from 2.11.0). Update with the same one-line install |
| 1.3.3 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0 or later) | **node-opcua 2.189.0, no packaging rewrites** — node-opcua moves from 2.187.31 to 2.189.0, the release VEXPLOR AAS Studio 2.12.3 is tested with. 2.189.0 reads no file beside the code when it loads ([node-opcua#1922](https://github.com/node-opcua/node-opcua/issues/1922)), so packaging no longer rewrites anything; every package is still refused unless its bundled reader reads an OPC UA server from an empty folder. The collector only reads (an OPC UA client), so no `nodesets` folder is needed beside the executable. Still Node.js 24.22.3. No change in what is read or sent. Update with the same one-line install |
| 1.3.2 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0 or later) | **Node.js security release and node-opcua 2.187.31** — the packages now carry Node.js 24.22.3 (1.3.1 carried 24.22.1), the November 2026 Node.js security release. node-opcua moves from 2.178.0 to 2.187.31, the release VEXPLOR AAS Studio is tested with; packaging rewrites the two places where it reads its own package.json at start-up, and every package is refused unless its bundled reader reads an OPC UA server from an empty folder. No change in what is read or sent. Update with the same one-line install |
| 1.3.1 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0 or later) | **Node.js security release** — the packages now carry Node.js 24.22.1 (1.3.0 carried 24.21.0), the October 2026 Node.js security release; running from source needs Node.js 22.23.4 or later (`engines`). No change in what is read or sent. Update with the same one-line install |
| 1.3.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (XGT needs 2.11.0 or later) | **Reads LS ELECTRIC XGT** (XGK · XGI · XGR · XGB with an FEnet module, XGT dedicated protocol over TCP 2004) — read only, a VEXPLOR extension binding written by AAS Studio 2.11.0 or later, built from LS ELECTRIC's published FEnet manual, tested against a test server ([Protocols](#protocols)). A [PLC field report](https://github.com/waceinc/vexplor-edge/issues/new?template=field_report.md) issue form collects real-PLC results for S7, MC and XGT |
| 1.2.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (S7 · MC need 2.10.0 or later, and the connect screen's Windows tab is in 2.10.0) | **Windows x64**: a zip package, the Windows service `vexplor-edge` (WinSW, LocalService account, delayed automatic start, restarted after a failure) and the one-line install `get.ps1` ([install — Windows](docs/install.md#windows)). **Reads S7 and MC** — read only, VEXPLOR extension bindings written by AAS Studio 2.10.0 or later, tested against test servers ([Protocols](#protocols)). A queue file another program holds for a moment (antivirus, indexer) no longer breaks sending, and a settings file saved with a byte order mark is read |
| 1.1.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (one-click screen from 2.7.0, health screen and MQTT login from 2.8.0) | Batch status also reports the factory PC (CPU, memory, disk, uptime, clock offset from the server), the line to the server (last success, last failure, round trip, oldest queued batch) and how equipment answers (response time, read success ratio, reconnects, last disconnect). A server that does not know these fields takes the batches as before ([guide §8-1](docs/usage.md#8-1-pc-line-and-equipment-state-collector-110-and-later)). Reads MQTT broker logins from the factory PC's `credentials.json` ("Login required" in AAS Studio 2.8.0). A full disk no longer stops the collector |
| 1.0.1 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (the one-click screen from 2.7.0) | Reopens lost equipment connections by itself (a PLC or MQTT broker restarted, a PLC switched on late). Connection errors show on the status screen ([guide §3-9](docs/usage.md#3-9-things-to-know)) |
| 1.0.0 | `vexplor.edge/1` | VEXPLOR AAS Studio 2.3.0 or later (the one-click screen from 2.7.0) | First release |

## License

[Apache License 2.0](LICENSE). The names and logos "VEXPLOR" and "WACE" are not covered by it ([NOTICE](NOTICE)).
