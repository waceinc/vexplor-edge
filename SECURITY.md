**English** · [한국어](SECURITY.ko.md)

# Security policy

## If you found a vulnerability

**Do not open a public issue.** Until it is fixed, publishing it puts the factories running this collector at risk.

Report it through this repository's **Security → Report a vulnerability** (GitHub private vulnerability reporting).
These details help us confirm it quickly:

- what you did and what happened (steps to reproduce)
- which version (`vexplor-edge --version`, or the commit)
- how it was installed (get.sh / by hand) and which server it connects to

We confirm and reply as soon as possible. After the fix we credit the reporter (or leave the name out if you prefer).

## Supported versions

Only the latest version receives security fixes. Please upgrade older versions.

## What the collector is built to hold

- It opens no port and accepts no connection; it only connects out to its server (and, when configured, the update
  notice source).
- It reads only what a person approved on the server and never writes to a device. The approval is kept on the server,
  so whoever controls the server controls what is read; the collector limits what a server can make it do (1.6.0):
  a PLC login from the factory PC goes only to that login's own address, OPC UA opens only with a known security mode
  (never weaker than `opcua.minimumMode`), and the numbers and shape of what the server sends are checked within fixed
  bounds before they are used.
- A broken settings or credentials file is reported by line and column, never by its content (1.6.0).
- On Windows the installer takes the data folder over on install and on upgrade — owner Administrators, rules reset —
  so a folder made beforehand by another user does not stay theirs (1.6.0).
- Every request carries an Ed25519 signature made with a key that is created on the PC and never leaves it.
- Packages are checked against `SHA256SUMS` by `get.sh` and `get.ps1` before anything runs.
