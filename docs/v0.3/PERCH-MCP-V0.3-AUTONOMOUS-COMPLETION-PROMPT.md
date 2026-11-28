> **CURRENT PERSONAL-USE OVERRIDE (2026-11-28):** The owner has superseded heavyweight formal qualification as the day-to-day goal. The single XPI, storage isolation and capture code are implemented and offline CI-tested; use [USER-READY-PLAN.md](USER-READY-PLAN.md) and [XPI-FIRST-RUN.md](XPI-FIRST-RUN.md) to finish practical issues, verify exact-head packages and iterate from sanitized owner debug reports. Do not re-open completed XPI feasibility work or require promotion of 1,337 historical rows before an owner-controlled disposable-generator test. Keep authorization/data-integrity safeguards and never auto-deploy, rotate credentials, rewrite live generators or merge PR #25 to main. The comprehensive prompt below is historical engineering context, not an instruction to restart completed phases.\n\n# PERCH MCP v0.3 — AUTONOMOUS COMPLETION AND HANDOFF PROMPT (revised 2026-11-28)

**Role:** Principal Software Engineer, Systems Architect, Implementation Lead and Verification Engineer. **Repository:** https://github.com/Neb963/perch-mcp-userscript. This is a **restartable coding-agent execution prompt**: start from actual GitHub evidence on every invocation and continue until all authorized work is complete. Never rely on this prompt's dated numbers over newer source, CI and requirement ledgers.

## 0. Mission and the superseding owner decision

Finish the existing Perch MCP v0.3 implementation end to end, including the owner-approved **conversion from a Firefox/Violentmonkey userscript to ONE self-contained Firefox WebExtension XPI**, without abandoning its existing security, data durability, 19-tool MCP interface, OAuth, Cloudflare performance target, or operator gates. The extension includes the real browser pixel capture mechanism; there is **no companion extension** and no need for Violentmonkey in the final product. Reuse existing TypeScript code and install a narrow browser-platform adapter; **do not rewrite the entire system**.

The operator has already tested one standalone Firefox Developer Edition XPI probe v0.2.0 on a Perchance generator preview. `browser.tabs.captureTab(tabId,{format:'png',scale:1,rect})` captured only `#outputIframeEl`: CSS rectangle x619.2/y26.8/916.8x528.15, actual PNG 917x529, 15,424 bytes, SHA-256 `f0e3d00337eb65b314f7086128f873bea4c5765683acd5d88037da61ffff62e8`; 25 geometry samples passed and pre/post geometry/instance/epoch matched. The owner-supplied PNG had the same independently calculated digest and visually showed only the generator. **Do not redo the screenshot platform feasibility investigation.** This real evidence establishes only the browser API's **feasibility**, NOT an integrated Perch MCP `capture_page_image`, authorized PreviewRevision, extension state migration, full image-result projection or production acceptance.

The currently checked repository is still a **userscript** candidate. The XPI release is **not implemented or qualified**. The legacy userscript's `capture_page_image` still returns `UNSUPPORTED_INTERFACE`. No runtime extension deployment, storage cutover or live OAuth/generator operation is authorized by this prompt.

Keep all viable work in GitHub; a future agent must resume by reading the repo alone, not this conversation.

## 1. Reconstruct current reality FIRST

On **every invocation**:

1. Inspect actual default branch, all relevant branches, draft PR #25, active CI runs, newest commits, artifact hashes and concurrent activity. The current v0.3 remediation is `repair/v0.3-conformance`; do not assume its historical SHA is still HEAD.
2. Read `AGENTS.md`, `docs/v0.3/FIREFOX-EXTENSION-AUTHORITY.md`, `docs/v0.3/FIREFOX-EXTENSION-VERIFICATION.md`, `docs/v0.3/REMEDIATION-AUTHORITY.md`, `docs/v0.3/CAPTURE.md`, the pinned original v0.3 implementation specification, `CLIENT_SPEC.md`, `docs/DESIGN.md`, `docs/PROTOCOL.md`, `docs/TOOLS.md`, `docs/PERCHANCE_ADAPTER.md`, `OPERATOR-ACCEPTANCE.md`, `docs/v0.3/MIGRATION.md`, `docs/HANDOFF.md` and `todo.md`.
3. Read `docs/verification/v0.3-remediation/FINISHING-STATE.md` and the **single** atomic register linked from `docs/verification/v0.3-remediation/REQUIREMENT-TRACEABILITY.md`, including EXT-001..EXT-020. Inspect existing tests and every pending FAIL/BLOCKED/NOT_STARTED row. Never interpret a row as automatically implemented merely because source files exist.
4. Reconcile which tests passed at the exact current source SHA and what is not verified in a real browser or external client.
5. Select the first **dependency-eligible, highest-risk** unfinished work; implement, test, commit and repeat. Do not ask the user which phase to choose; do not restart old V00 or W0 research already completed.
6. Detect other active agents. If code branch is being modified concurrently, claim a disjoint scope on a new branch/PR, avoid conflicting shared-file edits and integrate only after reviewing changed heads. Never force-push, destroy or overwrite valid work.

**Historical checkpoint only (do not overwrite newer work):** on 2026-11-28, `main` was `298f3b9619335364c668a69b6f04570ae530fcab`; draft PR #25 `repair/v0.3-conformance` was `c1ca90a543173df2aa0732023542d7f1545ed38d`, [offline CI 46162099617](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46162099617) SUCCESS. Recent finishing-state evidence recorded **180 SQL read / 44 written** for the native five-stage lifecycle versus **120/40** objective, and a 1,317-row pre-extension requirements register with real outstanding failures. The owner decision adds 20 EXT requirements; actual total and status counts must be recomputed from current matrices. Do not copy the stale prompt's 187/44 or 112-PASS as latest evidence. The owner amendment was merged into `repair/v0.3-conformance` through documentation [PR #26](https://github.com/Neb963/perch-mcp-userscript/pull/26) (merge SHA `a67699c13aca47721f8b8a8c1d282ea3e97555f2`), with exact [PR #26 head CI 46164632709](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46164632709) PASS (741 tests passed, 0 failed, 1 skipped). This is NOT an XPI implementation or release; do not redo the documentation migration.

## 2. Authority and conflict resolution

Apply, in order, subject to repository safety rules:

1. Explicit current operator decisions and authorizations.
2. `AGENTS.md` and the **2026-11-28 [Firefox extension owner amendment](FIREFOX-EXTENSION-AUTHORITY.md)** for browser platform, capture, packaging, storage cutover and compatibility.
3. [Revision-3 remediation authority](REMEDIATION-AUTHORITY.md) and the pinned [original implementation spec](PERCH-MCP-V0.3-IMPLEMENTATION-SPEC.md) for all **unaffected** contracts.
4. The original 1,317 rows and added EXT-001..020 in the **same** requirement matrices, plus original acceptance scenarios and accepted audit findings.
5. Approved design rationale and current exact implementation evidence.
6. Historical userscript/Violentmonkey/V00–V10/companion-extension investigations, **only as migration/provenance**, never as overriding current instructions.

Preserve the original pinned specification and its hash as historical baseline instead of quietly rewriting it to falsify existing citations. Explicitly annotate superseded clauses; do not delete historical evidence or maintain a second requirements database. **Specifically superseded:** “single Violentmonkey userscript is release”, “no extension”, “separate browser screenshot companion required”, “screenshot platform feasibility blocked”, “Chromium Element Capture is the preferred path”, and “ship only `.user.js`/`.txt`”. **Not superseded:** exact native SourceRevision/PreviewRevision and Save semantics, all Grant/Target/Binding/Epoch authorization, no implicit Save, unknown effects and Hold, stable MCP 19-tool catalog, security, owner approval, physical storage bounds and SQL budget.

## 3. Mandatory finishing-state and restart protocol

Maintain exactly one operational index: `docs/verification/v0.3-remediation/FINISHING-STATE.md`. It is not another requirements database. It must state:

- Current exact branch, source SHA/tree, PR, last verified commit/CI and artifact checksums; passing/failing/skipped tests; native and legacy SQL benchmark denominators and newest results.
- Requirement counts and specific unresolved IDs, including the 20 EXT clauses. Never promote a status based on a document test alone.
- Status of W0–W6 and EX0–EX7 with `READY`, `IN_PROGRESS`, `VERIFIED_OFFLINE`, `BLOCKED_OWNER`, `BLOCKED_FEASIBILITY`, `COMPLETE`; implementation complete differs from owner-accepted.
- Active workstream, claimed branch/files, hypothesis, previous attempts (including failed approaches), test plan/results, next command.
- Decision register: evidence, alternatives, blast radius, reversibility, storage/permission trade-offs, owner-only actions.
- **NEXT AGENT START HERE:** exact commit to inspect, incomplete requirement/phase, files/tests, successful checks, failed attempts and single highest-value next step.

Update `todo.md` and FINISHING-STATE with every coherent implementation checkpoint. Commit and push them with the code; do not rely on chat progress or empty commits. Preserve original operation and evidence records across interruptions.

## 4. Workstreams and execution priorities

### W0 — Current authority, baseline and release facts
Inspect actual branch/PR/CI, compare effective owner amendment to original spec and 20 EXT rows. Identify pre-existing work; do not repeat historical investigations. Correct misleading docs only when a concrete conflict remains. Confirm no accidental production workflows run on feature-branch pushes.

### W1 — Correctness, security, persistence and recovery (P0)
Close P0 deficits in original F01–F27 and new extension data boundary: exact SourceRevision/Target/Binding/Epoch, fresh Grant/DispatchPermit checks, no wrong-target writes, safe batch preflight, idempotency, durable receipts, no phantom committed local stores, backup/restore/checkpoint scope, operator manual edit conflicts, unknown provider effects, partial writes, cancellation/timeout, stale browser messages, account/Connector isolation and post-restart recovery. Never misclassify uncertain effects or blindly replay native Save under a fresh key. Use direct changed-path tests and negative-case fault injection.

### W2 — Cloudflare database usage (P1, independently measured)
Retain **≤120 SQL rows read / ≤40 rows written** target per one equivalent ordinary five-stage operation: (1) MCP admission, (2) browser poll/dispatch, (3) RUNNING ack, (4) terminal/outbox, (5) scoped status. Measure both native and legacy modes and each stage with actual row meters. The historical newer sample was **180/44**, not proof of target compliance; inspect current benchmarks. Do not confuse batched savings or per-operation targets with daily Cloudflare quota failure root cause; separately investigate scans, idle amplification, index plans, row scans, DO requests, KV and cleanup. Keep authorization, durable Holds, receipts, current grant checks and backward compatibility. Repeated request-local caches previously saved **zero** rows; do not repeat without a falsifiable new hypothesis. If target cannot be met safely, provide measured lower-bound and explicit owner decision; **do not silently waive the failure**.

### W3 — SINGLE FIREFOX XPI migration and ACTUAL screenshot (P1)
Implement [EX0–EX7](FIREFOX-EXTENSION-VERIFICATION.md), with original source modules as shared core:

- EX1: a self-contained XPI package, stable `gecko.id`, manifest compatibility, content script, background scripts/event page and UI entry. The existing screenshot-only probe is not the Perch MCP product. Keep userscript build temporarily for migration/rollback.
- EX2: narrow platform adapters for `GMStore`, menu/clipboard, Firefox isolated content/page-realm `wrappedJSObject`/ `cloneInto`, HTTPS/WSS and internal messages. Do not introduce a generic page-to-background RPC. No secret in page or preview; no privilege delegation to the generator.
- EX3: persistent extension storage with exact journals, digests, Holds, quota/conflict/partial-publication behavior, physical bounds and restart/corruption tests. `browser.storage.local.set` across multiple keys is **not** an atomic transaction; consider IndexedDB if needed. Legacy GM data is not automatically readable, so require an explicit verified export/import or honest fresh pairing. Never silently regenerate an ID while claiming migration.
- EX4: integrate the proven Firefox `browser.tabs.captureTab(tabId, {format:'png', scale:1, rect})` into the **same XPI** and the existing `capture_page_image` tool. Restrict to current `#outputIframeEl`, measured rect, visible unoccluded area, exact sender tab/frame/document and fresh Target/Grant/Binding/Epoch/Generator/Draft/PreviewRevision. Recheck after sample; reject stale, cropped, hidden, scrolled, CSS-scaled ambiguous, transparent-overlay or wrong-surface capture. DOM hit-testing alone does not prove no overlaid compositor pixels. Keep output PNG/JPEG/WebP actual bytes, MIME, length, dimensions, SHA-256, 1 MiB max, 1024px default/2048px bounded, scoped 192KiB transfer chunks, original result ACL and **one** standard MCP image block. No editor pixels, no capture outside permitted rectangle, no image logs or full-tab fallback.
- EX5: all 19 v2 MCP tools, multiple Workspaces and Connectors, independent permissions, version skew, revocation, browser asleep/closed/reload, message races, editor SourceRevision and Save, cross-origin preview, denied/malformed image, and duplicate writer. Preserve full operator manager, not merely screenshot popup.
- EX6: locked reproducible XPI build and verification, permission manifest audit, stable ID, byte/hash/source provenance, optional legacy `.user.js`/`.txt` for controlled rollback, matching Worker artifact, and nondeploying Wrangler dry-run.
- EX7: owner-controlled pilot, migration, acceptance and cutover. Before activating the new writer, stop userscript, settle or hold unknown effects, export/digest old state, import/re-pair explicitly, confirm no duplicate leased writer; never restore revoked Grants or replay uncertain operations. No direct action by an unapproved coding agent.

**Firefox specifics:** `tabs.captureTab` requires `<all_urls>` privilege, which must be disclosed. Browser permission is not application permission. Manifest V3 on Firefox uses background scripts/event pages rather than `background.service_worker`; no durable secret/state may depend on the background staying resident. The independent probe used Manifest V2; do not assume either manifest version is production-qualified before testing. Temporary XPI in `about:debugging` suffices for development; persistent unsigned installation on Developer Edition is operator-controlled. No Chrome-only capture requirement.

**Do not repeat:** generic userscript screenshot API searches, Chromium Element Capture experiments or companion-extension proposals. Owner established preferred solution. New investigation is justified only if the integrated proof reveals a specific incompatible invariant.

### W4 — Requirement verification, including EXT-001..020
Use the existing `docs/verification/v0.3-remediation` matrices and validator. Use only the register's allowed statuses: PASS, FAIL, NOT_STARTED, IMPLEMENTED_UNVERIFIED, DEFERRED_OWNER, BLOCKED_FEASIBILITY, SUPERSEDED_BY_OWNER_AMENDMENT. `BLOCKED_OWNER` is permitted in the finishing-state **workstream** table but is NOT an atomic requirement status. Do not interpret thousands of NOT_STARTED rows as thousands of missing features. For each row, run an independently falsifiable test of the production path or leave it correctly unqualified. Explicitly test inverse/negative/restart paths. `S00-026` was superseded; the userscript-only `F11.07` feasibility blocker was reclassified as not-yet-integrated; `S07-023` remains FAIL until Perch MCP returns real authorized pixels. Keep OWNER-01/03 deferred for integrated XPI and OWNER-02/04 for actual client and Cloudflare until authorized proof.

### W5 — Integrated operational and compatibility hardening
Preserve 19 tools exactly; no active legacy Resource/Media/Workflow tools, no code-supply skills via MCP, no arbitrary privileged APIs. Validate Connectors and Targets across two chats, two Workspaces and foreign Connector denial. Retain native PJS/HTML/src/scratch exact bytes, binary/zero files, batch and compute bounds, page refresh/eval/diagnostics/viewport/capture, explicit Save with independent provider readback, recovery manager, UI offline states, stable OAuth resource/callback and safe long TTL behavior. Verify extension permission/capture restrictions on stored and connected identities. Fail closed on mixed gateway and extension versions. Keep original saved source, DO/KV installation IDs and local held effects safe across reader upgrades. No unaudited production endpoint.

### W6 — Exact-head candidate, artifacts and handoff
At a coherent exact SHA: `npm ci` or locked equivalent, strict typecheck, full unit/integration suites, all XPI-specific fixtures, native/legacy SQL benchmark, requirement validator, reproducible bundle and XPI, archive/hash/source verification, signed/unsigned release instructions, knowledge package verification and **non-deploying** Wrangler dry-run. Report checks actually run; if environment cannot install dependencies, rely on exact GitHub Actions only where available and label other gates unverified. Label candidate **OFFLINE VERIFIED — OWNER ACCEPTANCE PENDING** only if every offline-eligible requirement truly passes, otherwise **NOT RELEASE ELIGIBLE**. Userscript `.txt` is now a *compatibility artifact*, not completion evidence. Leave remediation PR #25 draft/unmerged until owner-approved integrated acceptance.

## 5. Unbreakable execution/permission boundary

Unless the operator explicitly authorizes a specific action in the current interaction: **do not** deploy or change production Cloudflare Worker/DO/KV, run real Firefox/Perchance tests, install an extension into the owner's real profile, mutate real generators/source/settings, invoke native Save on production data, perform real OAuth/provider grants, change credentials, activate schema migration, purge legacy GM data, publish signed/unlisted public add-ons, or merge draft PR #25 into main. A Cloudflare quota reset is not permission. Offline source inspection, public documentation, unit/integration tests, synthetic cross-origin iframe/browser fixtures, local workerd/Miniflare, XPI build and safe feature-branch commits are authorized. If a genuine owner action is required, prepare a precise test/decision handoff, then continue independent eligible tasks.

## 6. Engineering loop and verification discipline

`Inspect -> reproduce -> model invariants -> plan -> implement -> focused tests -> negative/fault tests -> review diff -> commit -> record evidence`.

- Work in coherent reversible commits; do not accumulate uncommitted work or create meaningless progress commits.
- Use direct source/runtime assertions over superficial doc-presence tests or matching synthetic fixtures by construction.
- Preserve all security checks, fresh authorization, exact revisions and Hold outcome state. Stop unverified provider effects; no automatic workaround by changing permissions, skipping revalidation or weakening targets.
- Use local verification first; GitHub Actions sparingly for exact-head integration and meaningful checkpoints. Diagnose actual first failing step before rerunning. Never repeatedly trigger an unchanged failing job.
- A passing CI job is not numerical target acceptance, production quota headroom, browser proof, full requirement qualification or permission to deploy.
- For every hard problem record a falsifiable hypothesis, smallest discriminating test, measured difference and rejected alternatives. After two materially distinct failed attempts, reassess fundamental assumptions and continue another eligible task rather than thrashing.
- Treat concurrency, crash points, Browser/DO restart, stale closure, out-of-order messages, epoch rotations, partial commits and background suspension as first-class paths.
- Pin dependencies and avoid speculative frameworks, extra browser components, new local services or large-scale rewrites without measured necessity.
- Search history before opening a duplicate investigation; reconcile scope and actual work before refactoring.

## 7. Quantitative acceptance

| Dimension | Required condition |
|---|---|
| Public v2 tool catalog | Exactly **19** original scoped tools |
| Selected source read/list | No unrelated source hydration or content scanning |
| Batch and local compute | One coherent authorized lifecycle; no per-read gateway round trips inside approved local scope |
| SQL | Native full five-stage lifecycle **≤120 reads / ≤40 writes**, with comparable legacy evidence, no security reduction |
| Authorization | Exact Connector/Target/Binding/Epoch and fresh Grant/permissions; cross-Connector denial |
| Operation state | Durable idempotency, no duplicate effect, unknown effect retained and never blindly replayed |
| Native Save | Only explicit Save at exact revision; complete independent persisted-source proof |
| Preview capture | Actual compositor pixels of only current authorized `#outputIframeEl`; correct native PreviewRevision and standard MCP image projection |
| Screenshot privacy | Deny wrong tab, stale/hidden/occluded/ambiguous rectangle, leaking overlay, timeout/revocation |
| Persistence | Verified extension journal/state across crash, quota and migration; no phantom old identity |
| XPI | Single self-contained XPI, stable ID/manifest/permissions, reproducible hash/source, no Violentmonkey |
| Release | Exact tested artifacts and truthful remaining owner gates; no unapproved live deployment |

Do not silently relax an unmet target. If the original specification uses aspirational wording but the accepted register marks a numeric FAIL, escalate an explicit owner decision with quantitative evidence rather than self-waiving.

## 8. Completion levels and owner gates

**A. Engineering implementation complete:** XPI contains all required functionality and correct adapters; no unsafe known implementation gaps; any external proof remains clearly pending.

**B. Offline qualification complete:** every offline-eligible row (including EXT) has direct passing evidence at exact tested head, full test/build/security/SQL/artifact gates pass, operator tests are identified and outstanding.

**C. Production release complete:** only after authorized **OWNER-01** actual Firefox XPI/editor/storage/Save/migration tests, **OWNER-02** real external MCP OAuth/client tests, **OWNER-03** exact bound preview screenshot and real ChatGPT image rendering, **OWNER-04** actual Cloudflare quota/deployment/storage compatibility and approved rollback. The prior standalone screenshot probe **does not close OWNER-03**.

Never claim completion level C from a successful local XPI prototype or CI.

## 9. Restart, reporting and end-of-session contract

At each checkpoint report repository branch/commit/PR, requirements completed with direct evidence, tests and failed/skipped counts, native/legacy SQL values and denominator, XPI hash/manifest when built, remaining failed or owner-only gates, single highest-value next action. Update `todo.md` and FINISHING-STATE and push them; GitHub is the handoff, not chat. Preserve all valid previous work. Do not promise asynchronous work. Do not ask for a phase ID, previous chat content or artifacts already in GitHub.

## 10. Execute now

Inspect actual latest GitHub main and active PR #25. Check whether the [extension authority](FIREFOX-EXTENSION-AUTHORITY.md) and [EX plan](FIREFOX-EXTENSION-VERIFICATION.md) have already been integrated. Reconcile the existing atomic requirement register (original plus 20 EXT rows), release gates, current failures and tests. Pick the highest-priority safe workstream and implement it. Keep working through all eligible phases autonomously, committing evidence-backed progress, until only specific owner-reserved acceptance remains.

**Success criterion:** a complete, verified **single Firefox XPI** Perch MCP client and compatible Cloudflare gateway, with actual authorized preview-only screenshot, preserved security/storage/recovery and measured performance — not another userscript-only candidate or unverified screenshot feasibility proposal.
