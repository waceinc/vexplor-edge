# Edge contract — `vexplor.edge/1`

*Korean: [계약.md](계약.md)* · This is the canonical text. VEXPLOR AAS Studio keeps the copy its server follows in [`docs/edge-contract.md`](https://github.com/waceinc/vexplor-aas/blob/main/docs/edge-contract.md); the interop tests check the schemas, examples and signing example are identical.

One small program runs inside the factory — the **remote collector** (the "edge"). It reads PLCs and controllers and
sends the values out. This contract is what it talks to. **Two products implement the same server side** — VEXPLOR AAS
Studio and VEXPLOR Logic Studio Cloud — so one edge program serves both.

| | |
|---|---|
| Contract | `vexplor.edge/1` |
| Endpoints | `POST /edge/v1/register` (once) · `GET /edge/v1/read-list` · `POST /edge/v1/batches` |
| Schemas | [`docs/schemas/`](schemas/) — JSON Schema; worked examples in [`docs/examples/`](examples/) |
| Transport | HTTPS, JSON bodies, UTF-8. The edge connects out; nothing connects in to the factory |
| Identity | One-time registration code → the edge makes an Ed25519 key pair and registers the public key → every request is signed |
| Idempotency | (device, `bootId`, `seq`) — a batch sent twice is stored once |

## 1. Principles

1. **Outbound only.** The edge opens HTTPS connections to the server (port 443, optionally through an HTTP `CONNECT`
   proxy). The server never connects to the edge or into the factory network.
2. **Read only.** The edge reads equipment. It never writes to a PLC. The contract has no command channel and **no
   remote stop** — the server can only (a) change the read list, which takes effect after a person approves it, and
   (b) revoke the device, after which the edge stops sending.
3. **No AAS parser on the edge.** The server reads the AAS (AID — Asset Interfaces Description) and hands the edge a
   plain list of what to read and where. The edge knows protocols, not the AAS metamodel.
4. **Nothing is read before a person approves.** A new device, or a changed list, gets an empty list until someone
   approves the tags on the server.
5. **Values are not written into the AAS.** The server keeps them in its value store; the AAS keeps the interface
   description and references only.
6. **Add only.** Within `/1`, fields are only ever added. Both sides ignore fields they do not know. Anything else is a
   new contract (`vexplor.edge/2`, new paths `/edge/v2/…`), and the server keeps `/1` for at least one release.

## 2. Signing every request

Every request carries four headers:

| Header | Value |
|---|---|
| `X-Edge-Device` | The `deviceId` from registration. On `register` itself: the literal `register` |
| `X-Edge-Timestamp` | Unix time in seconds. The server accepts ±300 s from its clock |
| `X-Edge-Nonce` | 16 or more random bytes, base64url. Not reused by the device within 10 minutes |
| `X-Edge-Signature` | `ed25519=` + base64url (no padding) of the 64-byte signature |

The signed text is seven lines joined by `\n` (no trailing newline), UTF-8:

```
vexplor.edge/1
<METHOD, upper case>
<path and query exactly as sent, e.g. /edge/v1/read-list>
<X-Edge-Timestamp>
<X-Edge-Nonce>
<X-Edge-Device>
<lower-case hex SHA-256 of the body bytes — of the empty string for GET>
```

The first line is the contract name. Signing the body hash and the path — not the TLS session — lets the
signature survive TLS-inspecting proxies. The register request is signed with the key it registers (proof that the edge
holds the private key).

### 2.1 Second signature — ML-DSA-65 (optional, added within `/1`)

A device may also hold an ML-DSA-65 key (FIPS 204) and send a second signature, so a request stays provably the
device's even against a future quantum computer. It is additive in the sense of §1.6:

| Header | Value |
|---|---|
| `X-Edge-Signature-PQ` | `ml-dsa-65=` + base64url (no padding) of the 3309-byte ML-DSA-65 signature (pure ML-DSA, empty context) |

- It signs the same seven-line text as `X-Edge-Signature`. `X-Edge-Signature` stays required — the second signature
  is added to it, never used instead of it.
- It is a header of its own, not a second value inside `X-Edge-Signature`, so a server that does not know it reads
  `X-Edge-Signature` exactly as before.
- The edge sends the public key once, at registration, as `publicKeyMlDsa65` (§3), and signs the register request with
  both keys.
- A server that supports it lists `ml-dsa-65` in the registration answer's `server.signatures`. From then on, for that
  device, a missing or wrong second signature is answered 401 `SignatureInvalid`, the same as a wrong Ed25519
  signature. A device registered without `publicKeyMlDsa65` is checked with Ed25519 only and the header is ignored.
- A server that does not support it ignores the field and the header and leaves `server.signatures` out (read it as
  `["ed25519"]`) — the edge then knows only Ed25519 protects its requests on that server.
- `/1` has no key change. A device that should gain the second key registers again with a new code.
- VEXPLOR Edge sends it from 1.5.0; VEXPLOR Logic Studio checks it from 1.42.4.

**Worked example** (RFC 8032 §7.1 test key 1 — never use it for a real device):

| | |
|---|---|
| Private key seed (hex) | `9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60` |
| Public key (base64url) | `11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo` |
| Request | `POST /edge/v1/batches`, device `dev_8Q2K7M4N`, timestamp `1792141205`, nonce `bm9uY2UtMDAwMDAwMDAwMQ` |
| Body | [`docs/examples/signed-batch.body.json`](examples/signed-batch.body.json) (exact bytes, no trailing newline) |
| Body SHA-256 | `c0d5d9913f729fa8d4893e7f6c30fd2e665d42559f84642514365e0955427651` |
| `X-Edge-Signature` | `ed25519=vEOC6NvXN1SGvT7EJPnqD1O4ji89dr-Uk1UVaUqO94fX5-RVDpwhEwnAW2dVXAkRSztL_kHUP7LgTvQL1LwiCA` |

## 3. Register — `POST /edge/v1/register`

A person creates a **registration code** on the server (it belongs to one workspace, works once, and expires — 24 hours
unless the server says otherwise). The edge is installed with that code, makes its own Ed25519 key pair, keeps the
private key on the machine, and sends:

Request `vexplor.edge.register/1` — `code`, `publicKey` (32 raw bytes, base64url), `device` (`name`, optional
`hostname`, `software` `{name, version}`). Response **201** `vexplor.edge.registration/1` — `deviceId`, `registeredAt`,
`server` (`tool`, `version`, `contract`), `limits`, `readList` (`path`, `pollSeconds`).

Optional, §2.1: `publicKeyMlDsa65` (ML-DSA-65 public key, 1952 raw bytes, base64url) in the request, and
`server.signatures` (e.g. `["ed25519", "ml-dsa-65"]`) in the response.

The device belongs to the code's workspace and sees nothing else. A code that is unknown, used or expired answers 401
`RegistrationCodeInvalid` — the server does not say which. The same public key cannot be registered twice (409
`KeyAlreadyRegistered`).

## 4. Read list — `GET /edge/v1/read-list`

What to read, already resolved from the AAS by the server. Response **200** `vexplor.edge.readList/1`:

- `revision` — opaque string; changes whenever the list changes. Send it back as `If-None-Match: "<revision>"` to get
  **304** when nothing changed. The response carries it as `ETag` too.
- `state` — `pending-approval` (nothing approved yet: `interfaces` is empty), `approved`, or `paused` (approved before,
  stopped by a person: `interfaces` is empty, the edge stops reading).
- `pollSeconds` — how long to wait before asking again (the edge may ask sooner after a 2xx batch answer reports a
  different `readListRevision`). A server may give a shorter value while the device waits for approval (AAS Studio gives
  10 s — an approval reaches the device within seconds).
- `interfaces[]` — one per equipment connection: `interfaceId`, `packageId`, `aasId`, `globalAssetId`,
  `interfaceName` (the AID interface), `protocol` (`OPCUA` · `MODBUS` · `MQTT` · `HTTP` · `S7` · `MC` · `XGT`), `endpoint` (AID `base`),
  `security`, `intervalMs`, and `tags[]` — `tagId`, `propertyName`, `address` (AID `href`), optional `key`, `type`,
  `unit`, `fields` (the remaining AID form fields, as text, by name), and optional `intervalMs` that overrides the
  interface's for that tag.
- `security` — `mode` (`None` · `Sign` · `SignAndEncrypt` for OPC UA; `None` · `TLS` otherwise), optional `policy`, and
  optional `credentialRef`. **The list never carries a password or a key.** `credentialRef` names a credential the
  installer stored on the edge machine; the edge looks it up locally.
- An MQTT tag may carry a **value path** in `fields.vxp_payloadPath` (AAS Studio 2.13.0) — which value of a JSON message
  the tag takes (`data[0]`, `data.hr1`, `[-1].data[0]`; grammar in AAS Studio's usage §8). `address` stays the topic, so
  several tags may share one address with different paths. An edge that supports it sends the picked value, typed as
  the tag's `type` asks (a number in text becomes a number only for `integer` and `float`), and sends a sample with an
  `error` (`No value — …`) when the path finds nothing; it never sends 0 or an empty string in its place. An edge that
  does not support it reads the whole message, as before — the field is additive, the contract version stays.
  VEXPLOR Edge reads it from 1.4.0.

An interface whose protocol the edge does not support is skipped and reported in the next batch's `status`.

`S7` and `MC` were added to the list in edge 1.2.0 and AAS Studio 2.10.0 without a new contract version — the change
is additive in the sense of this section: an older edge does not read such an interface, reports why in
`status.interfaces[].lastError` (`S7 is not read by this edge yet`) and keeps reading its other interfaces. `XGT` was
added in edge 1.3.0 and AAS Studio 2.11.0 in the same way (an older edge reports `XGT is not read by this edge yet`).
All three are VEXPLOR extension bindings, not AID 1.1 bindings, and read only:

| `protocol` | Equipment | `endpoint` | `address` |
| --- | --- | --- | --- |
| `S7` | Siemens S7-300 · 400 · 1200 · 1500, S7comm over ISO-on-TCP (TCP 102) | `s7://host[:102]?rack=0&slot=1` | As TIA Portal / STEP 7 shows it, optional `:TYPE` — `DB10.DBD4:REAL`, `M10.3`, `DB2.DBB0:STRING[20]` |
| `MC` | MELSEC Q · L · iQ-R · iQ-F, MC protocol 3E binary (the port set in the PLC) | `melsec://host:port?series=Q` (`Q` · `iQ-R` · `iQ-F`) | As GX Works shows it, optional `:TYPE` — `D100`, `D200:REAL`, `D10.3`, `X1F` |
| `XGT` | LS ELECTRIC XGK · XGI · XGR · XGB with an FEnet module, XGT dedicated protocol (TCP 2004) | `xgt://host[:2004]?series=XGK` (`XGK` · `XGI` · `XGR` · `XGB` · `XEC`) | As XG5000 shows it, optional `:TYPE` — `D100`, `D200:REAL`, `D100.3`, `P0001A`, `%MW100`, `%IX0.0.3` |

`security.mode` is `None` and there is no `credentialRef`. The frames are tested against test servers built from the
published formats.

### 4.1 Tag hints (added in 2.5.0 — optional, advisory)

Each tag may carry three hints for a receiver that shows the list to a person before approval (another product
building its own read list with `aidReadList` from `@aas/bundle` gets the same):

- `semanticId` — the semanticId of the model element the tag's value belongs to (found by the same rule as the live
  overlay and runtime events). Absent when the property resolves to no element, or to more than one.
- `suggestedRole` — `run_state` · `counter` · `alarm_source` · `meter` · `condition` · `quality` · `value`, from a
  table of semanticIds (`apps/api/src/edge/tag-hints.ts`, exact match). Unknown semanticIds suggest `value`.
- `limits[]` — `{ bound: "usl" | "lsl", value, semanticId, source }` from properties of the same file that bound this
  value (e.g. TechnicalData `MaxSettingForce` for `SettingForce`), and from a `Range` element with the same semanticId
  as the value (`min` → `lsl`, `max` → `usl`). A value may have several (a performance limit, a safety limit, a range);
  all are listed with their `source` (`<submodel idShort>:<idShortPath>`), the properties first and the ranges after.

Hints are **not part of `revision`**: a server update that adds or changes hints never asks a site to approve again,
and an edge never restarts for one. An edge ignores them. A person confirms every role and limit — a hint decides
nothing on its own.

## 5. Batches — `POST /edge/v1/batches`

Request `vexplor.edge.batch/1`:

- `bootId` — a UUID made fresh every time the edge process starts.
- `seq` — integer from 1, +1 for every new batch within the boot. **(device, `bootId`, `seq`) is the idempotency key.**
- `readListRevision` — the list the values were read with.
- `createdAt`, `samples[]` — `tagId`, `observedAt` (device time when known, else read time), `receivedAt` (when the
  edge read it), `value` (number, string, boolean or null), optional `quality` and `error`.
- optional `status` — `startedAt`, `queuedBatches`, `droppedBatches`, `software`, and per interface `connected` and
  `lastError`; from 1.1.0 also the PC, the line and how equipment answers (`host`, `server`, per-interface fields — §5.1). A
  batch with no samples is a valid heartbeat.

Response **200** `vexplor.edge.batchResult/1` — `bootId`, `seq`, `accepted`, `duplicate`, `rejected[]` (`index`,
`tagId`, `code` — e.g. a tag that is not in the approved list), and the server's current `readListRevision`.

`rejected[].code` says why one sample was not stored: `NotApproved` (nothing approved yet), `UnknownTag` (not in the
approved list), `PackageUnavailable` (the file is gone or no longer the device's), `BadTime`, `TooLong`, `TypeMismatch`
(e.g. text for a `float` tag). The other samples of the batch are stored; a refused sample is not sent again.

A batch the server already has answers 200 with `duplicate: true` and stores nothing again. The server does not require
`seq` to arrive in order or without gaps.

**Order.** The edge sends one batch at a time, oldest first, and starts the next only after the previous one was
answered — a backlog after an outage arrives before the batches read after it. A receiver may therefore treat a batch
older than the last it stored from the same device as a backlog, not as a clock fault.

### 5.1 Hardware and line state (added in edge 1.1.0 — optional)

From edge 1.1.0 `status` carries the fields below as well. All are optional; a server that does not know them ignores
them (principle 6) and takes the batch as before. A value the OS cannot give is left out, never sent as 0 or null.
Measuring them opens no connection — the PC is read through Node itself (`os`, `fs.statfs`, `/proc/meminfo`), the
server's clock from the `Date` header of the answers the edge gets anyway.

`status.host` — the PC the collector runs on. Measured at most every 30 s; batches in between repeat the values.

| Field | Meaning |
|---|---|
| `cpuPercent` | CPU busy, 0–100, average since the previous measurement |
| `memoryUsedPercent` | Memory in use, 0–100. Linux: `MemTotal − MemAvailable`. Left out on other systems |
| `diskFreeBytes` · `diskFreePercent` | Free space on the file system that holds the state folder (`stateDir`, where the queue is), as available to the edge's user |
| `uptimeSeconds` | Seconds since the PC started |
| `processUptimeSeconds` | Seconds since the edge process started |
| `queuedInMemory` | Batches waiting in memory because the disk took none (§6, "A full disk") |
| `queueWriteError` · `queueWriteErrorAt` | Why the last write of a batch to the queue failed (e.g. `ENOSPC`), and when. Left out if writing never failed since the process started |
| `clockOffsetMs` | Server clock minus edge clock, ms; positive when the server is ahead. From the `Date` header (whole seconds) of the server's answers: each answer bounds the offset by when the request was sent and when the answer arrived, and the middle of the overlap of the last 10 ranges is reported. Left out until an answer with a `Date` header arrived |

`status.server` — the line to the server.

| Field | Meaning |
|---|---|
| `lastSendOkAt` | When a batch last got a 2xx; null before the first |
| `lastSendError` · `lastSendErrorAt` | Why the last batch without a 2xx failed (no answer, or the status and `code`), and when |
| `sendFailuresSinceOk` | Batch requests without a 2xx since the last one with |
| `roundTripMs` | Average round trip of the last 10 answers, ms, connection and TLS included. Left out before the first answer |
| `oldestQueuedAt` | When the oldest batch still on the PC was made; null when nothing waits (`queuedBatches` is there since 1.0) |

`status.interfaces[]` — how each interface's equipment answers, next to 1.0's `connected` and `lastError`.

| Field | Meaning |
|---|---|
| `responseMs` | Average time of the last good reads (up to 100), ms. Left out before the first |
| `readOkRatio` | Share of the last 100 reads and connection attempts that succeeded, 0–1. A read where every tag came back an error, and a failed connection attempt, count as failures |
| `reconnects` | Times a lost connection was opened again, counted since the read list was applied. Equipment that was off from the start and came on later is 0 |
| `lastDisconnectAt` | When the connection was last found lost (a first connection that failed included); null if never |

A batch's `status` is the state when the batch was made. Batches queued during an outage carry the state of that time
and arrive later in order, so the current state is that of the newest batch.

## 6. Limits, errors and what the edge does

Limits come with the registration (`limits`) and may be lowered at any time — the server then answers 413 or 429.
Defaults: `maxBatchBytes` 1 048 576, `maxSamplesPerBatch` 5 000, `requestsPerMinute` 60, per device.

Errors use one envelope, `vexplor.edge.error/1` — `code`, `message`, `retryable`, optional `retryAfterSeconds`.

| Status | `code` | The edge |
|---|---|---|
| 400 / 422 | `BadRequest` · `SchemaMismatch` | Keeps the batch in a local "refused" folder, does not resend, continues with the next |
| 401 | `SignatureInvalid` · `UnknownDevice` | Stops sending, keeps the queue, raises a local alarm. Never re-registers by itself |
| 401 | `ClockSkew` | Retries after checking the clock (logs the server `Date` header) |
| 401 | `RegistrationCodeInvalid` | Register only — asks the installer for a new code |
| 403 | `DeviceRevoked` | Stops sending, keeps the queue, raises a local alarm |
| 409 | `KeyAlreadyRegistered` | Register only — makes a new key pair and asks for a new code |
| 413 | `PayloadTooLarge` | Splits the samples into new batches (new `seq`), keeps the original in "refused" |
| 429 · 503 | `RateLimited` · `Unavailable` | Waits `Retry-After` (seconds), resends the **same** batch |
| 5xx · network · timeout | `ServerError` | Resends the **same** batch with backoff: 1 s doubling to 5 min, ±20 % jitter |
| Any other status (404, 405 …) | — | As 5xx: resends the same batch with backoff and logs it. Only 401 (not `ClockSkew`) and 403 stop the edge — another answer comes from something between (a proxy, an upgrade) |

**Local queue.** Every batch is written to disk before it is sent and deleted only after a 2xx. When the queue reaches
its configured size, the oldest batches are dropped and counted in `status.droppedBatches` — never silently.

**A full disk (edge 1.1.0).** When a batch cannot be written to disk the edge does not stop: the batch waits in memory
and is sent from there, in the same order. Memory holds at most 1,000 batches and 100,000 samples; beyond that the
oldest batches are dropped and added to `status.droppedBatches`. Once the disk takes writes again, the batches in memory
are written first, in order. The failed write is reported in `status.host.queueWriteError` and `queueWriteErrorAt`, the
batches in memory in `status.host.queuedInMemory`. Batches in memory are lost if the process ends meanwhile.

**How long a batch may wait.** An unsent batch is kept at most `maxQueueDays` (default 30 days, an edge setting); older
ones are dropped and counted the same way. A receiver keeps its duplicate memory (the idempotency key of §5) **longer
than that**, so a batch resent at the end of an outage is still recognised as a duplicate.

## 7. Network

- HTTPS only. The edge refuses an `http://` server address except on this machine (loopback, for tests).
- Proxy: `HTTPS_PROXY` / configuration, HTTP `CONNECT`, TLS end to end. Allow-lists should name the server host, not
  an IP address.
- The full list of outbound destinations is the server base URL (and the update source, outside this contract).

## 8. The AAS Studio server side

With `EDGE` empty (the default) it starts off and an admin turns it on in the screen — Settings → Remote collectors →
"Turn on remote collection" (2.7.0). `EDGE=on` is always on and `EDGE=off` always off; then the screen's switch is
locked. Never on in demo mode. It needs a store with runtime state (memory, folder or PostgreSQL — all of them). The
read interval it hands out is `COLLECT_INTERVAL` when set, otherwise 5 s.

**One-click connect (2.7.0)** — the screen's "+ Connect a collector" uses the routes below in one go. When the code is
made with the list shown at that moment and `approve: { revision }`, the device it registers reads exactly that list at
once (if the files change meanwhile it still reads what the person saw, and the screen says "the files changed after
approval"). The screen makes the collector's one-line install command
(`curl -fsSL https://github.com/waceinc/vexplor-edge/releases/latest/download/get.sh | sudo sh -s -- --server … --code …`).

| For people (login or API key) | |
|---|---|
| `GET /edge/status` | On or off, whether the screen may switch it (`switchable`), and the list now (`revision`, machines, tags) |
| `POST /edge/enable` `{ enabled }` | Admin session only. Switches it on a server with `EDGE` empty (409 where `EDGE` is set) |
| `POST /edge/registration-codes` `{ approve? }` | A one-time code for the caller's workspace — shown once, valid 24 h. With `approve: { revision }` (from `/edge/status`) it is approved in advance — refused (409) when the revision differs |
| `GET /edge/devices` | Devices of the workspace, with `changedSinceApproval` when the files changed after approval, who approved (`approvedVia` `code` · `person`) and the last batch (`lastSeenAt`, `samplesReceived`, `lastStatus`) |
| `GET /edge/devices/:deviceId/read-list-preview` | What approving now would grant, and its `revision` |
| `POST /edge/devices/:deviceId/approve` `{ revision, intervals? }` | Grants exactly the previewed list; refused (409) when the files changed meanwhile. `intervals` `{ <interfaceId or tagId>: ms }` (100 ms – 1 h) sets read intervals — re-approving with other intervals gives the edge a new revision |
| `POST /edge/devices/:deviceId/pause` · `/resume` · `/revoke` | Empty list from now on · read the approved list again · the device is refused from now on |

A device belongs to the workspace of whoever made its code and never sees other workspaces, even when an admin approves
it. Its list holds only files that workspace owns (shared files are readable but cannot take values). On a server that
splits workspaces, a device registered before the split is refused until it registers again. Registration is limited
to 10 attempts a minute per address and 120 per server. A changed list is not handed out until someone approves it again. The mock edge `scripts/mock-edge.mjs` of VEXPLOR AAS Studio is a
reference client (`node scripts/mock-edge.mjs --server https://… --code …`).

## 9. What this contract does not claim

It is a VEXPLOR contract, not an IDTA specification. The read list is derived from AID (IDTA-02017) submodels, but
supporting this contract does not mean full AID support — protocols and form fields the server cannot resolve are left
out of the list.
