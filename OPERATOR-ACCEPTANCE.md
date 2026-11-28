## Firefox XPI v0.3 owner gate — do not treat CI as acceptance

The v0.3 candidate is now a **single, self-contained Firefox XPI**, with
Firefox 153+ minimum, stable extension ID and explicit `<all_urls>`
browser permission for screenshots. It starts **inactive**. It is not
approved for production installation, credential migration, live Save,
native generator mutation or Cloudflare deployment merely because CI passes.

The current exact engineering checkpoint and unresolved failures are in
[FINISHING-STATE](docs/verification/v0.3-remediation/FINISHING-STATE.md).

**OWNER-01 (Firefox, storage, Save and migration):** In a disposable,
operator-approved profile and generator, confirm original userscript disabled,
settle/Hold unknown operations, inspect XPI ID and requested permissions,
choose explicit fresh pairing (no automatic GM import), verify startup,
manager status, correct native revisions, multi-workspace isolation, persisted
state and Holds across reload/background suspension/crash and forced quota
errors; only then test explicit Save with independent persisted readback.
Rollback must release the new writer before enabling the old userscript.

**OWNER-02 (external OAuth and MCP client):** Pair a real external client
with current Cloudflare endpoint only under owner approval. Validate 19-tool
catalog, wrong Connector/Workspace/Target denial, revocation, stale/duplicate
operations, browser asleep/closed, version skew and unknown-effect recovery.
Do not log credentials or actual generator source.

**OWNER-03 (image privacy):** In an approved disposable generator, confirm
`capture_page_image` returns real PNG compositor pixels of **only**
`#outputIframeEl`, correct SourceRevision/PreviewRevision/Target/Grant/Epoch,
dimensions, MIME, digest and one standard MCP image block rendered by
ChatGPT. Attempt hidden/occluded/cropped/transparent/zoomed frames,
wrong-tab/forged sender, changed iframe, source edit during capture and
Grant revocation during capture. Every ambiguous case must deny pixels.
The earlier standalone Firefox probe is not this integrated proof.

**OWNER-04 (Cloudflare, quota and rollback):** Only after engineering
resolves or an owner explicitly adjudicates **180/44 vs ≤120/≤40** measured
native SQL, validate real D1/DO/KV usage, quota headroom, OAuth resource,
storage compatibility, deployed binary hashes, old/new gateway version skew,
and rollback without replaying unknown effects. No quota reset authorizes
deployment by itself.

For each gate, retain redacted pass/fail evidence, exact XPI and Worker SHA,
browser/extension version, source revision, operation ID and relevant
measurements. A failed gate leaves PR #25 draft/unmerged and the extension
not release eligible.

---

> **Owner decision 2026-11-28:** The supported release target is **one Firefox XPI**. A standalone user-operated Firefox probe captured an actual 917×529 PNG of `#outputIframeEl` with `browser.tabs.captureTab({rect})`, but integrated MCP capture and extension persistence are not yet implemented or OWNER-03 qualified. See [amended owner authority](docs/v0.3/FIREFOX-EXTENSION-AUTHORITY.md) and [acceptance plan](docs/v0.3/FIREFOX-EXTENSION-VERIFICATION.md). The existing verification candidate remains a userscript; do not misidentify it as an XPI.

# Perch MCP v0.3.0 offline verification candidate

Use the exact tested unmerged PR head, release manifest and SHA-256 checksums. Matching Worker and **legacy userscript** versions are 0.3.0; a matching extension release does not yet exist. The package's default configuration leaves v2 assignment, v2 execution, provider writes, push, and estimated admission policy disabled. Preserve already-established native storage authority.

All external acceptance is DEFERRED_OWNER. Review the [acceptance matrix](docs/verification/v0.3/ACCEPTANCE.md), [migration and rollback](docs/v0.3/MIGRATION.md), [capture feasibility](docs/v0.3/CAPTURE.md), and [measured capacity](docs/verification/v0.3/PERFORMANCE.md). Keep the development PR unmerged until the operator has chosen a deployment and acceptance path.

| Gate | Operator-only pass evidence |
|---|---|
| OWNER-01 | Firefox WebExtension content isolation, internal background-message authorization and durable storage/restart semantics. Use authorized disposable fixtures to verify draft identity, path and byte readback, reload/manual-edit races, fenced rebind, preview freshness and precise diagnostics. Save only with explicit permission and intended native SourceRevision. Verify persisted source independently and reconcile uncertain dispatch without replay. |
| OWNER-02 | In actual MCP clients, approve exact Connector resource and PKCE client/callback. Verify one Connector with two simultaneous chats using explicit different Targets, plus a second Connector denied across both Workspaces. Confirm catalog refresh and old Grant denial after upgrade. |
| OWNER-03 | Capture actual pixels only after a positively verified preview surface, crop, Binding, epoch and revision can be established. Qualify standard image content and dimensions/digest in the actual MCP client. The legacy userscript still reports unsupported. The new XPI must demonstrate exact native PreviewRevision/Target, compositor privacy, valid screenshot bytes and standard MCP image result before this gate passes. |
| OWNER-04 | Confirm current account configuration, preview build controls, exact Worker, preserved SQLite/DO/KV namespace IDs, supported hibernation and advisory HTTP fallback. Check actual quotas and completion/recovery reserve. Exercise staging and compatible rollback with existing storage modes and exact persisted receipts. |

Before any authorized rollout, archive native draft source and Resource customizations separately. Check ACTIVE, UNKNOWN and PARTIAL records. Preserve the pairing and current installation IDs. During testing, record exact commit and paths, measured counters, revision/digest proofs and terminal outcomes. Keep source and credentials out of diagnostic evidence. Restore a compatible reader or forward-repair after native or v2 authority cutover.
