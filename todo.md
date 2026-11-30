# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14–C18 complete; C19–C21 active (C19 earliest eligible). C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Prior baseline `698f046db8de152138a6ac4c4d12b3309fec036b`: C16 complete (CI passed).

C17–C18 completed with live isolated packaged `dist/perch-mcp-firefox.xpi` verification on local `/usr/bin/firefox-devedition` (161.0b2) plus unit/integration regression tests:
- Fixed `setViewport` host/viewport scaling fit and float transform tolerance (`apps/extension/src/preview.ts`, `capture-geometry.ts`) for desktop/mobile capture without clipping.
- Fixed Firefox Xray `.map()` failure on page `src.list()` (`apps/extension/src/adapter.ts`) and Xray `ArrayBuffer` byte copy for lossy OffscreenCanvas encoding (`apps/extension/src/capture-encoding.ts`).
- Scoped `transferCapture` in `apps/extension/src/controller.ts` to 5-field `BrowserImageScope` (avoiding 18-field envelope rejection on `/api/v1/tab/image`) and added capability-change heartbeat refresh (`scheduleCapabilityRefresh`).
- Added authenticated extension-origin QuickJS Web Worker port bridge (`apps/extension/src/compute-worker-port.ts`, `background-runtime.ts`, `content.ts`, `protocol.ts`, `main.ts`, `runtime-tools.ts`) so isolated WASM compute runs in extension origin under CSP.
- Added isolated packaged Firefox XPI harness & tests (`tests/browser/firefox-harness.ts`, `tests/browser/firefox-xpi.test.ts`) + unit regression tests (`tests/unit/controller.test.ts`, `tests/unit/firefox-privileged-runtime.test.ts`).

## Active checklist

- [x] C14: restricted publication for native/mixed COMPUTE+WRITE_SOURCE and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE; storage/recovery/retention/quota audit.
- [x] C15: retire duplicate Resource runtime/routes/adapters/dependencies, unused media handlers, and obsolete v1 execution paths/routes after C14 while preserving historical recovery and archival export.
- [x] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
- [x] C17–C18: packaged Firefox actual bound pixels, desktop/mobile, scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity, scoped MCP image delivery.
- [ ] C19: actual packaged Firefox QuickJS Worker, source-free/restricted access, declared modules/files, staged writes, interruption/cancellation/revocation/restart, no source ACL expansion.
- [ ] C20: scoped integration cursor, freshness/state convergence, native syntax/runtime telemetry and redaction.
- [ ] C21: verify full wait/cancel/restart/revocation and cost obligations, including graceful close and bounded cleanup.
- [ ] C05/C06/C08/C09: compress SPEC to 40–60 KB atomic obligations, complete repository/package hygiene, 100% conformance mapping + tests, proportionate fail-closed CI.
- [ ] C22: governed src fetch, native Save, receipts, completion reserve, OAuth code 60s, capacity targets and remaining mandatory cases.
- [ ] C23/C24: strict exact-head offline qualification, isolated packaged Firefox offline verification (`/usr/bin/firefox-devedition` 161.0b2), remove temporary extraction/plan artifacts, final clean verification & handoff.

## Blockers / deferred qualification

Real ChatGPT, Perchance and Cloudflare live production endpoints and native Save acceptance are owner-only (C25); offline verification uses isolated mocks/fixtures and offline packaged Firefox.

## Next action

Execute C19 (isolated QuickJS execution edge cases & Firefox CSP negative/revocation/resource-limit checks), then C20 (preview state & diagnostics convergence) and C21 (bounded delivery waits, cleanup & cancellation).
