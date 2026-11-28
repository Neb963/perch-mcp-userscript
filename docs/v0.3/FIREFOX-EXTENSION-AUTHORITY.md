# Perch MCP v0.3 — Firefox WebExtension owner amendment (EXT-2026-11-28)

**Status: accepted product direction; implementation NOT complete.** This is a normative owner decision as of 2026-11-28, overriding conflicting browser-platform, screenshot-feasibility, packaging and setup language in the original v0.3 specification, v0.3 revision-3 audit, v0.1–v0.2 baseline documentation, and prior coding prompts. Other security, transport, MCP, performance and persistence requirements remain in force. Read alongside [remediation authority](REMEDIATION-AUTHORITY.md), [capture evidence](CAPTURE.md), [transition plan](FIREFOX-EXTENSION-VERIFICATION.md), and the [atomic requirements register](../verification/v0.3-remediation/REQUIREMENT-TRACEABILITY.md).

## 1. Exact product and release contract

- **Canonical supported browser client:** one self-contained Firefox WebExtension distributed as one XPI. It replaces the previously canonical Firefox/Violentmonkey userscript. Do not require Violentmonkey, a companion extension, native messaging daemon, headless browser, local tunnel/server or second application for normal operation.
- **Existing gateway preserved:** the Cloudflare Worker, Registry/Workspace Durable Objects, OAuth, Target/Binding/Epoch model, 19-tool v2 MCP contract, current consent/grant checks, exact native Save behavior and image transfer contracts remain authoritative. Do not migrate or deploy the gateway merely to package the extension; verify wire/version compatibility and only change a gateway interface if proven necessary.
- **One implementation, adapters:** reuse the current TypeScript business logic, native Perchance adapter, operation controller, manager, diagnostics, contracts and tests. Add explicit browser-platform adapters (content script/page realm, privileged background capture/network, scoped internal messaging, durable storage, UI/menu/clipboard). Do not fork a second independent controller or recreate the product from scratch. Keep the existing userscript build as a **temporary legacy migration/rollback artifact only** until an approved cutover.
- **Canonical release package:** XPI and its hash/manifest/source provenance plus Worker package where applicable. Do not present a userscript-only release as satisfying this amended product. The repository name `perch-mcp-userscript` and old source path `apps/userscript` may remain unchanged during a staged migration; names are historical, not architecture authority.
- **Current release truth:** the repository currently builds a Violentmonkey userscript and its `capture_page_image` returns `UNSUPPORTED_INTERFACE`; the new XPI client and MCP-integrated screenshot do **not** yet exist. Do not label this architectural decision itself as finished implementation or production acceptance.

## 2. Evidence: preview pixel capture proven, full contract not yet proven

The owner executed a **single standalone Firefox extension probe v0.2.0** in Firefox Developer Edition and supplied a capture PNG and diagnostic JSON on 2026-11-28. The diagnostic reports `RECTANGULAR_PIXELS_VERIFIED`, API `browser.tabs.captureTab`, `format:png`, `scale:1`, requested rectangle `{x:619.2,y:26.8,width:916.8,height:528.15}` CSS pixels, resulting image **917 x 529** pixels, **15,424** PNG bytes, SHA-256 `f0e3d00337eb65b314f7086128f873bea4c5765683acd5d88037da61ffff62e8`. The user-supplied PNG independently hashes to the same digest. Before/after probe instance `0e6c7819-9cca-45b2-9c89-d14873f41da5`, epoch 1 and viewport geometry were unchanged; 25 geometry samples passed. Visual review shows only the running generator, no Perchance editor controls. The single-extension probe had no Violentmonkey dependency, no cloud calls and no source mutation. **Owner evidence is local/conversation-supplied, not tracked as executable repository tests; do not commit the screenshot, source content or raw browser diagnostics to this public repository.**

This establishes **technical feasibility** of Firefox rectangular, actual-pixel preview capture. It does NOT establish Perch MCP's bound Generator/Draft/Target/SourceRevision/PreviewRevision, authorization, exact standard MCP image transfer, browser update/restart, page scrolling/occlusion/scale, or availability while hidden. It does NOT make screenshot requirements PASS. The old `BLOCKED_FEASIBILITY` diagnosis premised on userscript-only APIs is obsolete; actual product implementation remains a release blocker.

Authoritative APIs: [Mozilla tabs.captureTab](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabs/captureTab) (Firefox privileged API; requires `<all_urls>`), [ImageDetails rect/scale](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/extensionTypes/ImageDetails), [Firefox extension background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background), [storage.local](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage/local). The probe used Manifest V2. A production manifest version must be separately selected and qualified on the pinned Firefox Developer Edition version; Firefox MV3 uses background scripts/event pages rather than a supported `background.service_worker`.

## 3. Trust boundaries and capture protocol

```text
Remote Agent -> existing OAuth/MCP/DO queue -> validated scoped operation
    -> extension trusted content controller on https://perchance.org editor top frame
        -> exact native Generator/Draft/Binding/SourceRevision/PreviewRevision fence
        -> exact #outputIframeEl and page geometry/epoch attestation
        -> scoped internal extension request (no page-exposed general RPC)
            -> privileged background verifies sender tab/frame, approved command,
               current capture entitlement, current tab URL and bounded rectangle
            -> browser.tabs.captureTab(tabId, {format, scale, rect})
            -> decode/validate image and size, no screenshot logging/retention
        -> revalidate same binding, preview document/epoch/revision and geometry
        -> existing authorized image-transfer/result projection
    -> standard MCP image block for the same authorized Connector/Target
```

**Least-privilege requirements:** The installed extension must explicitly disclose the broad `<all_urls>` screenshot privilege Firefox requires for unattended `captureTab`. Granting that browser permission does **not** expand Perch MCP's application authority: the background SHALL accept only the fixed capture command from its own verified top-frame controller on `https://perchance.org`, and SHALL reject requests from previews, arbitrary tabs/pages, websites, other extensions, injected scripts, or unsolicited agents. Do not create a generic tab screenshot/network/DOM-eval/RPC bridge. Match exact tab ID, sender document/frame, bound Workspace, current Grant/Target/Binding/Epoch/capture permission and operation deadline at both request and result boundaries. All provider writes remain in the existing native page adapter with current fencing. Page-controlled preview JS is untrusted.

**Pixels and geometry:** Capture only the visible, unoccluded rendered `#outputIframeEl` rectangle. Determine coordinates in the API's CSS-pixel coordinate space from `getBoundingClientRect`, actual page zoom/scroll/layout, border and transforms; compare before/after and image decoded dimensions. The existing `set_viewport_size` can scale logical preview dimensions on-screen: do not claim that a 390 x 844 logical iframe produced a 390 x 844 PNG if the actual captured rectangle was downscaled. Return actual output dimensions, logical viewport, DPR and display scale separately. Require fully in-bounds visible preview or safely position it without changing source; reject hidden, clipped, scroll-partially-visible, cross-tab or geometrically ambiguous surfaces. DOM hit-testing alone does NOT exclude `pointer-events:none` overlays or composited transparent content: establish controlled preview-only composition or reject when privacy cannot be proven. Never return, persist, upload, log or silently crop from a full-editor image. No fallback DOM reconstruction. Capture remains read-only and may not implicitly Save.

**Freshness and races:** Parent iframe/window proxy identity is not sufficient to attest a child document across navigation. Verify the exact bound native PreviewRevision/source receipt and capture epoch before and after pixel acquisition. If preview navigates, Binding changes, Grant is revoked, permission expires, timeout/cancel fires or geometry/occlusion changes, fail closed and discard bytes. A before/after check cannot make a renderer screenshot physically atomic; record that limitation, strengthen with document-specific signals and do not mislabel uncertain pixels. Distinguish unsupported environment, permission denial, stale/unknown revision, changed document, wrong surface, limit exceed and transient capture error.

**Artifact contract:** Retain the accepted `CAPTURE_PREVIEW + PREVIEW_CONTROL` checks, maximum 1 MiB decoded image per operation, at most 1024 px longest edge by default and bounded opt-in 2048 px, existing 192 KiB scoped transport chunks/10 min expiry, digest/MIME/signature verification, original result ACL and standard MCP image block. Do not leak image bytes through diagnostic logs or extra base64 fields. User activation is not a routine requirement for agent-initiated capture **once** the operator has installed and granted the explicitly disclosed privilege. No screen/share picker or long-lived video track is needed.

## 4. Browser platform, state and transport migration

- Run privileged controller in a Firefox content-script isolated world; use only **narrow** tested Firefox `wrappedJSObject` / `cloneInto` seams to the Perchance page realm. No page privilege delegation, raw native API bridge, injected credentials, generic event-RPC or CSP bypass.
- Keep durable credentials, pairing, Workspace IDs, Assignment/Binding/Epoch namespaces, staged writes, Holds, checkpoints and recovery evidence in extension-owned persistence, never page `localStorage`. The GMStore-to-WebExtension adapter **must not assume** that a series of `browser.storage.local.set` calls is an atomic transaction. Specify storage journal/commit semantics, crash recovery, actual serialized-byte quota, 64 MiB bound, and response order. Use IndexedDB if necessary for transactional persistence; `unlimitedStorage` is not a promise of unlimited disk. Preserve fail-closed Hold behavior.
- Install a stable `browser_specific_settings.gecko.id` and retain it across upgrades. Operator may load an unsigned temporary XPI via `about:debugging`, or a persistent unsigned XPI in Developer Edition with the appropriate browser setting; do not require a public AMO listing. Unlisted signing can be considered later but is not mandatory.
- Network transport stays exact approved HTTPS/WSS gateway origin with `credentials:omit`, `redirect:error`, bounded timeouts, explicit authentication and no token URLs; move only operations that demonstrably need privileged networking to background. Firefox MV3 event pages can suspend: do not rely on background memory for durable operations or continuous sockets. Preserve the working content-context WebSocket/poll fallback with verified lifecycle behavior.
- Existing Violentmonkey storage, installation identity and held operations are not readable by the extension automatically. Support an explicit operator-controlled export/import or clean fresh pairing, with digest and provenance verification; **never** silently mint a new installation identity while claiming the old installation migrated. Do not overwrite or lose legacy GM data during transition. Define export shape, per-key provenance, no credential export by default, acceptance and rollback of old unsynced operations.
- Prevent dual execution: before extension admission, disable/pause the old userscript controller and verify no active lease or ambiguous operation. Preserve old artifact for rollback without automatically restoring old Grants/Target/credentials. Same-version checks reject mixed/unknown client builds; no unapproved gateway schema migration or deployment.

## 5. Atomic extension requirements (new current owner amendment)

These IDs are appended to the existing single [atomic traceability register](../verification/v0.3-remediation/SPEC-06-13.md) with initial `NOT_STARTED` status. Evidence from the standalone probe qualifies the architecture's feasibility only, **not** any runtime outcome below.

| ID | Requirement / directly falsifiable acceptance |
|---|---|
| EXT-001 | One independently installable Firefox XPI contains all normal browser-client capabilities; no Violentmonkey or companion extension required. |
| EXT-002 | Same implementation core supports staged legacy userscript build until operator-authorized cutover; no independent logic fork. |
| EXT-003 | Firefox isolated content script preserves native editor behavior and rejects all unauthorized page-world privilege escalation. |
| EXT-004 | Background capture accepts only internal, sender-tab/document verified exact capture messages; wrong sender fails before capture. |
| EXT-005 | Unattended screenshot privilege is disclosed, version-qualified and consented by operator; application capture ACL still enforced. |
| EXT-006 | Screenshot bytes correspond to actual compositor pixels inside current visible `#outputIframeEl`, not editor/screen/DOM reproduction. |
| EXT-007 | Capture rejects uncertain crop, occlusion, transparency overlays, clipping and wrong-window/tab geometry. |
| EXT-008 | Capture freshness is attested to exact Target/Binding/Epoch/Generator/Draft/PreviewRevision pre/post acquisition. |
| EXT-009 | Logical viewport, display scale, DPR, actual PNG dimensions and SHA-256 are independently measured and reported accurately. |
| EXT-010 | Capture honors existing byte/dimension/format/ACL/expiry constraints and returns one standard MCP image result. |
| EXT-011 | Cancellation, timeout, permission denial, navigation, rebind, revocation and stale replies discard pixels and fail closed. |
| EXT-012 | Extension storage retains exact identity, local revisions, journals, Holds and scoped checkpoints across crashes and restart. |
| EXT-013 | Storage capacity/write conflicts/quota exceed and partial publication never generate false commit or delete live recovery data. |
| EXT-014 | Secrets and gateway credentials stay outside the Perchance page/preview, diagnostics and exported artifacts. |
| EXT-015 | Existing HTTPS/WSS transport remains correctly scoped, redirect-safe and functional across background suspension. |
| EXT-016 | Old GM installation data supports explicit verified operator migration or honest fresh-pair/reset with no phantom transfer. |
| EXT-017 | Mixed client/gateway versions and simultaneously running legacy/extension controllers fail closed before conflicting writes. |
| EXT-018 | Build emits reproducible XPI with stable gecko ID, correct manifest/permissions and exact commit/hash provenance. |
| EXT-019 | Firefox Developer Edition installation/update/restart/manual-edit/Save/preview negative paths meet owner acceptance gates. |
| EXT-020 | Activation, migration, coexistence and rollback cannot erase Held operations or silently restore revoked authorization. |

No new MCP tools are introduced. The SQL ≤120/40 question remains independently open and must not be weakened by this amendment.

## 6. Approval and release boundary

The owner has approved the **architectural direction** of a **single Firefox extension** and supplied positive stand-alone preview-pixel evidence. The owner has **not** authorized unattended use of the actual private browser/profile, production deployment, real provider mutations, OAuth login, destructive migration, publication or merging draft PR #25. Engineers may implement, build, test and commit extension code and deterministic/offline fixtures in an isolated branch. Real environment OWNER-01/03 and provider OWNER-02/04 remain explicit operator gates. A successful v0.2.0 screenshot probe does not close any end-to-end acceptance requirement.