# EX2 — shared browser-platform seam and Firefox storage primitive

Baseline: `218837422d8768086d1487f76c3347eeaa8908be`.
Development branch: `feat/v03-firefox-extension-ex2`.

The existing TypeScript `main.ts` accepts an explicit `BrowserPlatform`
parameter. It preserves its native adapter, manager, controller, transport,
grant/Target/Binding/Epoch and verified Save paths. The legacy userscript
still invokes the same implementation automatically. An extension build can
set `__PERCH_EXTENSION_BUILD__` to suppress legacy startup and invoke
`startPerchMcpExtension(platform)` after an authorized cutover.

`FirefoxKeyValueStore` provides extension-owned per-key storage operations
and metadata-only `getKeys()`; it never reads page localStorage or legacy
GM values. Errors (including lost acknowledgements) propagate, while
`ChunkStore` retains responsibility for immutable generations and pointer
reconciliation. Multi-key `storage.local.set` is not transactional.

**Not qualified:** this is a staged, non-activated adapter. It is not an EX3
journal/capacity/identity migration implementation, a 64 MiB storage
qualification, protection against simultaneous old/new writers, or an
integrated screenshot. The EX1 XPI continues to be inert. No EXT status
promotion from this source-only interface.

Next: EX3 integration, verified explicit migration/fresh pairing, hard
dual-writer fence and browser-specific negative-case fixtures. EX4 capture
follows only after those boundaries exist.

## Firefox compatibility correction

MDN browser-compat-data records `storage.local.getKeys()` support starting
with **Firefox 144**. The EX1 manifest initially declared Firefox 128,
which would allow unsupported installations. Minimum is now Firefox 144;
the operator's intended Firefox Developer Edition 157 exceeds this bound.
Source: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/StorageArea/getKeys
