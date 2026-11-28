# Firefox extension migration — incremental implementation, verification and rollback

**Authority:** [accepted EXT-2026-11-28 amendment](FIREFOX-EXTENSION-AUTHORITY.md); [revision-3 remediation](REMEDIATION-AUTHORITY.md); [capture evidence](CAPTURE.md); [single requirement register](../verification/v0.3-remediation/REQUIREMENT-TRACEABILITY.md). **Status: EX1 inactive packaging shell implemented on a feature branch, pending exact-head CI; EX2–EX7 not implemented.** This plan is for a single XPI replacing the userscript. The independent v0.2.0 extension preview-capture probe succeeded in real Firefox, but did not execute the MCP pipeline.

## Canonical state and non-goals

Use the exact current GitHub head and CI, not static numbers here. As of 2026-11-28, the working v0.3 remediation PR is #25, branch `repair/v0.3-conformance`, candidate `0.3.0` with a Violentmonkey bundle. No production extension/XPI build, extension storage migration, or integrated `capture_page_image` exists. The EX1 artifact is explicitly inactive and cannot be installed as a working client. A historical source tree may contain `apps/userscript/`; do not rename directories as a substitute for functionality. Keep the 19 v2 MCP tools, Cloudflare authority and SQL target separate.

## Work stages and binary exits

| Stage | Executing component and required proof | Release/rollback boundary |
|---|---|---|
| EX0 — authority / scope | Reconcile current PR/CI/source; record owner amendment and exact requirements; historical documents explicitly labeled. | Documentation only; no runtime impact. |
| EX1 — packaging shell | Build one installable temporary Firefox XPI with stable `gecko.id`, content script, background scripts/event page and manager entry; include offline manifest/package tests, no Cloudflare calls. | Legacy userscript remains runnable. |
| EX2 — browser adapters | Replace `GMStore` with extension-owned state via `KeyValueStore`; adapt menu/clipboard, isolated `wrappedJSObject`/narrow `cloneInto`, strict URL routing, allowed transport. Prove no page realm sees credentials. | Keep parallel *builds*, not parallel active controllers. |
| EX3 — storage and lifecycle | Crash/restart, overwrite, corrupted manifest, quota error, unknown ack, 64 MiB physical limit, old-stale-epoch and cross-Workspace isolation; explicit GM-to-extension import or fresh pairing. Preserve identities only with exact provenance; no shared user-script store assumed. | Do not activate new writer until evidence is migrated/resolved or explicitly quarantined. |
| EX4 — capture | Adapt proven `browser.tabs.captureTab(tabId,{format:'png',scale:1,rect})` to validated current `#outputIframeEl`; verify source/preview revision, bounds/occlusion, 390x844 & 1024x768 logical cases, zoom/DPR/scroll, cross-origin child, navigation and revoked Target. Decode PNG and use the existing image-transfer/result projection. | Never fall back to whole-tab screenshot or DOM approximation; fail closed. |
| EX5 — integration | Exercise all 19 tools and 4 owner gates against extension-specific fixtures; mixed-version and duplicate-client rejection, network failure, revoked capture, inactive/suspended background, multi-tab, Save uncertainty. | No real provider mutation without explicit authorization. |
| EX6 — reproducible XPI | Locked install, typecheck, unit/integration, archive checks, manifest permission audit, exact XPI hash/tree/commit, nondeploying Wrangler dry run. Keep userscript compatibility artifact only if explicitly needed for rollback. | XPI is canonical pending owner acceptance; no production/deployment/PR merge. |
| EX7 — operator cutover | Operator verifies native draft/export, UNKNOWN/PARTIAL Holds, authorized screenshot client image block and exact Target, active leases; pause userscript, settle effects, import or re-pair, install XPI, confirm no dual writer, then activate. | Retain old userscript and compatible gateway reader for controlled rollback, but never run both simultaneously. |

Every stage must list exact tests, negative-case evidence, source SHA and remaining unqualified requirements in `todo.md` and `docs/verification/v0.3-remediation/FINISHING-STATE.md`.

## Capture implementation contract

Use one extension with a top-frame controller and a narrow privileged background capture module. Validate an internal fixed command shape (operation ID, nonce, exact sender tab/frame/document, Target, Binding generation, Epoch, expiry, expected PreviewRevision and requested image limits). Reauthorize before capture and revalidate after it; derive the rectangle from the current iframe `getBoundingClientRect` in capture API CSS-pixel coordinates. Keep capture work bounded; reject hidden/clipped/scaled geometries that cannot satisfy output size or privacy requirements. Decode resulting image, verify PNG signature, actual bounds/dimensions, digest, size, no unrelated compositor pixels and proper image result. No screenshot bytes in redacted logs, errors or export. Compare actual 1024x768 logical sizing with displayed rectangle; CSS scaling means they may differ. Preserve `set_viewport_size` reset (even after failed capture) and 45-second idle restore semantics from the existing adapter.

Test matrix minimum: exact visible frame; hidden/offscreen; scroll; zoom and device scale; CSS transform; cross-origin iframe; overlay `pointer-events:none`; transparent preview background; frame navigation before/during/after; forged preview messages; wrong tab/sender; stale Grant/Target; revoked permission; timeout; cancellation; image truncation/corruption; 1 MiB/max dimension; supported MIME; original-Grant `operation_status`; browser restart; background suspension; back-to-back commands; manual edit dirty and new unsaved PreviewRevision. A pre/post window proxy match alone is not a complete document proof. Any uncertain image is discarded. The probe's 25 geometry samples are **feasibility evidence**, not a substitute for these cases.

## Storage migration contract

- Freeze old GM writes and store a protected export manifest with format/version, installation ID, namespace, keys/digests/sizes, credentials-redaction flags, operations, Holds and revision provenance. Keep original GM data intact.
- Import only after all bytes and scoped identities verify; use prepare/commit marker that survives restart, refuse collision/unknown prior publication. For credentials, prefer explicit re-pair; never export credentials in cleartext by default.
- Validate `browser.storage.local` versus IndexedDB physical/transactional semantics. A multi-key `set` is **not** a transaction. Reuse `ChunkStore`/journals only after tests prove that the adapter's failure/order/size semantics match. Select migration storage format based on tested durability and recovery, not convenience.
- Before any new dispatch, reconcile existing ACTIVE/UNKNOWN/PARTIAL and duplicate extension install. An incompatible reader must not trigger migration automatically. On rollback, pause extension and recover through a compatible reader, never reinstate revoked Grants or replay a provider write with a fresh operation key.

## Permissions and browser behavior

`<all_urls>` is required by Firefox's `tabs.captureTab`; declare it explicitly and document the browser-wide permission risk. Application behavior remains tightly limited to the selected Perchance editor and current authorized MCP Target. Additional `tabs`, `storage`, `unlimitedStorage` or gateway host rights must be tested, justified and listed in release metadata, not assumed. Use Firefox background scripts/event pages for Manifest V3; Firefox does not support MV3 background service workers. Ensure liveness does not depend on a permanently resident background. No side-loading or unsigned installation is automatic: actual XPI activation belongs to the operator.

## Acceptance evidence and cutover stop conditions

The operator's prior 2026-11-28 screenshot image has SHA-256 `f0e3d00337eb65b314f7086128f873bea4c5765683acd5d88037da61ffff62e8`; image 917x529, 15,424 bytes, derived from rectangle x619.2 y26.8 width916.8 height528.15 at scale1. It proves Firefox rectangular capture. No private screenshot asset is checked in. Do not claim EXT-001..020 or S07-023 PASS without direct tests of **the actual new extension runtime**. OWNER-01/03 must be repeated after integration; OWNER-02/04 remain independent. Confirm SQL ≤120/40 separately or retain explicit FAIL, do not reclassify through architecture change.

A failed EX stage keeps PR draft and candidate marked **NOT RELEASE ELIGIBLE**. No new Cloudflare deployment, browser installation, real provider operation, credential rotation, destructive migration or PR merge may be performed by the coding agent unless explicitly approved for that exact action.