# Perch MCP specification

<!-- perch-spec-grammar: 1 -->

> Sole normative product specification; `packages/contracts/src/` defines schemas/caps. Tags declare verification tiers.

Contracts (`packages/contracts/src/`): envelopes, target, operations-v2, filesystem-v2, development-v2, paths, compute, capture-image, public-fetch, effect-policy, errors.

## Invariants (INV)

**INV-001 — Authority (I1).** [Integration]
- **INV-001.01** [Integration] Derive routing, Connector/Grant/Workspace/Assignment/Binding/Epoch, perm ceiling, keys & endpoints from auth state; never model args, Target/Slug hints, Host/Origin alone or stale cache. Cases: `AUTH-004:original-scope`, `SCOPE-004:binding-fence`, `AUTH-002:development-profile`.

**INV-002 — Fencing (I2).** [Unit]
- **INV-002.01** [Unit] Recheck revoke, suspend, pause, lease/Epoch, Assignment/Binding gens/revs, Source/Local/Preview/Saved preconds, cancel & deadline at admit, post-await & pre-effect/publish/disclosure. Cases: `SCOPE-007:pre-effect-installation-fence`, `STORE-003:authority-transaction`, `STORE-003:dispatch-postflight`.

**INV-003 — Fail-closed (I3).** [Integration]
- **INV-003.01** [Integration] Reject bad, ambiguous, oversized, foreign, stale or revoked inputs (INVALID_INPUT, SCOPE_DENIED, TARGET_NOT_FOUND, STALE_TARGET, STALE_EPOCH, STALE_REVISION, BINDING_MISMATCH, PAUSED, TAB_OFFLINE, LIMIT_EXCEEDED, UNSUPPORTED_INTERFACE) pre-admit/permit/mutate; 0 fallbacks. Cases: `MCP-001:authenticated-wire`, `SYS-005:no-retired-dispatch`, `AUTH-003:revocation`.

**INV-004 — Effect honesty (I4).** [Integration]
- **INV-004.01** [Integration] Pre-effect -> REJECTED/NONE (CANCELLED/NONE only if 0 effect proven); dispatched/uncertain/timeout -> UNKNOWN (EFFECT_UNKNOWN) or PARTIAL (PARTIAL_EFFECT) + Holds/reserves; 0 auto-replay or lost-ACK success. Cases: `SYS-005:authority-transition`, `OP-003:restart-outbox`.

**INV-005 — Isolation (I5).** [Browser]
- **INV-005.01** [Browser] Separate client, Worker, DOs, bg, content, page/preview, QuickJS Worker & UI; keep creds, source, raw URLs/bodies, pixels & internals out of untrusted DOM/guest/agent/logs/exports; 0 generic bridges. Cases: `SYS-003:preview-message`, `SYS-003:console-credentials`, `SYS-001:firefox-lifecycle`.

**INV-006 — Durability (I6).** [Integration]
- **INV-006.01** [Integration] Keep IDs, version markers, native drafts, checkpoints, Holds, terminal outbox/receipts & R/O archives across restarts/transitions/cleanups; 0 implicit Save. Cases: `STORE-001:native-receipt`, `OP-003:restart-outbox`, `SYS-004:source-save`.

**INV-007 — Bounds (I7).** [Integration]
- **INV-007.01** [Integration] >=128b IDs (`[A-Za-z0-9_-]{1,128}`), >=256b secrets, 1-100 keyset paging, UTF-8 caps (512 KiB env, 256 KiB meta/worker/storage, 192 KiB payload, 64 KiB log), bounded queues/retries/observers/GC, 0 SQL wait poll. Cases: `STORE-002:argument-byte-limit`, `STORE-002:result-byte-limit`, `ID-004:explicit-target-routing`.

**INV-008 — Honesty (I8).** [Browser]
- **INV-008.01** [Browser] Report capabilities, Source/Local/Preview/Saved revs, readiness, failures & tiers truthfully; mocks never replace `[Browser]` or `[Owner]`. Cases: `ID-003:revision-semantics`, `SYS-001:firefox-lifecycle`.


## Product and trust boundaries (SYS)

**SYS-001 — Product.** [Integration, Browser, Owner]
- **SYS-001.01** [Integration] Ship 1 Firefox XPI, controller/adapters, Cloudflare Worker, Registry/Workspace DOs & OAuth KV; 0 companion clients/extensions, headless browsers, tunnels or native daemons. Cases: `SYS-001:single-client`.
- **SYS-001.02** [Browser] Firefox Developer Edition >=153.0, MV2 event background, Gecko ID `perch-mcp@neb963.local`; tolerate unload anytime (I6). Cases: `REL-001:manifest-and-diagnostics`, `SYS-001:firefox-lifecycle`, `SCOPE-006:browser-lease-lifecycle`.
- **SYS-001.03** [Owner] Temporary or persistent unsigned XPI install in Developer Edition; AMO signing optional. Cases: `SYS-001:unsigned-install`.

**SYS-002 — Actor boundaries.** [Integration, Browser]
- **SYS-002.01** [Integration] Client owns intent, Target & knowledge; Worker runs pinned OAuth/MCP SDK, checks inputs pre-admit & holds 0 creds/exec/knowledge; Registry owns principals/Grants/policy/assignments/reserves while Workspace DO owns lease/queue/ledger/outbox/media (I5). Cases: `SYS-002:client-worker`, `SYS-002:registry-workspace`.
- **SYS-002.02** [Browser] Controller checks native ID/fences, capture/compute & local views/stage/checkpoints/recovery; editor owns drafts/preview/Save; console owns pair/manage/transitions/policy/Activity/Recovery with 0 agent admin tools (I1). Cases: `SYS-002:controller-editor`, `SYS-003:preview-message`, `SYS-003:console-credentials`.

**SYS-003 — Privilege separation.** [Integration, Browser]
- **SYS-003.01** [Browser] Isolate content script via narrow wrappedJSObject/cloneInto seams (0 delegation/RPC/CSP bypass); bind postMessage by req/caller ID, origin, WindowProxy, doc/preview Epoch, Binding & untrusted SourceRevision; render console in closed ShadowRoot with native secret prompts & trusted events (I2,I5). Cases: `SYS-003:preview-message`, `SYS-003:console-credentials`.
- **SYS-003.02** [Integration] Reject model creds/source/storage/admin claims; imported source/knowledge confers 0 policy authority (I1,I5). Cases: `SYS-003:secret-boundary`.

**SYS-004 — Compatibility and scope.** [Integration, Owner]
- **SYS-004.01** [Integration] Upgrade Connector keeping endpoint & Binding with fresh v2 consent; ban per-Workspace tokens, dup Connectors, D1/R2, external media/hosting, proxies, implicit Save & lifecycle automation keeping src/ access (I3,I6). Cases: `SYS-004:endpoint-upgrade`, `SYS-004:target-resource`, `SYS-004:source-save`.
- **SYS-004.02** [Owner] Keep deployment origin/ID, Registry installation, Workspace IDs, OAuth KV, creds, wire profiles, pinned SDK & persistent storage/protocol IDs. Cases: `SYS-004:deployment-identity`.

**SYS-005 — Contract and recovery authority.** [Integration, Owner]
- **SYS-005.01** [Integration] Admit only 19 tools (development-v2), rejecting targetless calls, bad creds & retired routes (I3); authority changes fence admission, keep Holds (I4) & require consent (SCOPE-005); incompatible builds return UPGRADE_REQUIRED leaving local recovery/editor open, while rollback forward-fences revoked Grants/Targets (I6). Cases: `MCP-001:authenticated-wire`, `SYS-005:no-retired-dispatch`, `SYS-005:authority-transition`, `SYS-005:incompatible-rollback`.
- **SYS-005.02** [Owner] Refresh cached 19-tool discovery or reconnect same endpoint without routine re-consent. Cases: `SYS-005:catalog-refresh`.


## Identity (ID)

**ID-001 — Principals and scope.** [Unit, Integration]
- **ID-001.01** [Integration] Connector authenticates 1 principal at `/mcp/<connectorId>` (no token URLs); chats share auth without shared selection while separate Connectors isolate tasks; Workspace holds <=1 Assignment (assignmentGeneration), <=1 Binding (generatorId, empty/set draftId, installationId, bindingGeneration, display slug) & monotonic Epoch (reconnect bumps Epoch, not Target) with isolated queues/recovery (I1,I5). Cases: `SCOPE-001:assigned-discovery`, `ID-001:connector-isolation`, `SCOPE-004:binding-fence`.
- **ID-001.02** [Unit] Target is nonsecret selector only; never route via Slug, chat ID, clientId or caller native ID (I1). Cases: `ID-001:target-nonsecret`.

**ID-002 — Canonical records.** [Unit, Integration]
- **ID-002.01** [Unit] Fail closed on malformed records: Connector(id,label,rev,suspended,endpoint,contractVersion), GrantV2(id,connectorId,clientId,audience,permissionCeiling,state,expiresAt,rev,credentialEpoch,contractVersion=2), Workspace(id,label,rev,connectorId|null,assignmentGeneration,bindingGeneration,binding|null,epoch,permissions,permissionRevision,paused,transition|null), Binding(generatorId,draftId,installationId,slug), OperationScope(connectorId,grantId,workspaceId,assignmentGeneration,bindingGeneration,epoch,tabInstanceId,policyRevision,permissionRevision,contractVersion); require >=128b IDs, >=256b secrets, lossless Generator IDs & nonnegative safe ints (I3,I7). Cases: `ID-002:canonical-fields`, `ID-002:entropy-and-generations`.
- **ID-002.02** [Integration] Bind original scope records across fork reconciliation & runtime operation checks (I3). Cases: `AUTH-004:original-scope`.
- **ID-002.03** [Unit] Require lower-case canonical UUIDs and the standard variant where the protocol specifies a UUID. Private browser request, installation and pairing identifiers require v4. Keep opaque Workspace and Target identifiers on their established schemas. A malformed retained identity blocks new execution and allocation while keeping authenticated recovery available. Cases: `ID-002:canonical-protocol-uuids`, `ID-002:retained-identity-migration`.

**ID-003 — Revisions and effects.** [Unit, Browser]
- **ID-003.01** [Unit] SourceRevision digests verified PJS/HTML/src bytes+identity; LocalRevision digests scratch/imports; FileDigest hashes 1 file only (I8). Cases: `ID-003:exact-bytes`.
- **ID-003.02** [Browser] PreviewRevision matches applied preview SourceRevision (else unknown); SavedRevision requires saved readback; Operation, 1-use DispatchPermit & Hold keep original scope (I4,I6). Cases: `ID-003:revision-semantics`.

**ID-004 — Target syntax.** [Unit, Integration]
- **ID-004.01** [Unit] Validate `w2.<workspaceId>.<assignmentGeneration>.<bindingGeneration>` (target.ts: `[A-Za-z0-9_-]{1,128}`, safe ints no leading 0s except 0, <=180 chars); reject aliases (I3). Cases: `ID-004:syntax-bounds`.
- **ID-004.02** [Integration] Issue Target only when assigned+bound (null unbound); require explicit Target on execution, generator_info, operation_status & cancel_operation (workspace_status optional); ban nested batch Targets (I1). Cases: `ID-004:explicit-target-routing`.


## Authorization (AUTH)

**AUTH-001 — OAuth scope and lifetime.** [Unit, Integration, Owner]
- **AUTH-001.01** [Integration] Resolve issuer from config or pairing secret (never Host/forwarded); check sig, issuer, `/mcp/<connectorId>`, active Grant, client & credentialEpoch pre-disclosure; keep v2 Grants (`expiresAt=null`), refresh & DCR alive over idle/restarts/transitions/0 Workspaces/pause/suspend/outages until revoked (suspend pauses exec keeping refresh; refresh keeps Grant ID/audience; new Grants inherit 0 old ops) & enforce `900..315360000`s KV TTLs (I1,I6). Cases: `AUTH-007:persistent-renewal`, `AUTH-001:ttl-900`, `AUTH-001:ttl-1800`, `AUTH-001:ttl-3600`, `AUTH-001:ttl-7200`, `AUTH-001:ttl-86400`, `AUTH-001:ttl-604800`, `AUTH-001:ttl-2592000`, `AUTH-001:ttl-2073600`, `AUTH-001:ttl-31536000`, `AUTH-001:ttl-315360000`.
- **AUTH-001.02** [Unit] Enforce persistent v2 Grant model (`expiresAt=null`, reject finite/revoked) & finite access TTL (`2073600s` def [24d], `60-315360000s` cfg; >24d exp pending refresh/timer) vs `2^31-1 ms` overflow & unauth DCR 100/h def (<=10,000 cfg, rejects count; refresh/tools exempt) (I7). Cases: `AUTH-001:persistent-consent`, `AUTH-001:access-lifetime`.
- **AUTH-001.03** [Owner] real OAuth refresh across restart, KV metering, revocation & retries. Cases: `AUTH-007:client-interop`.
- **AUTH-001.04** [Integration] Validate the persisted installation contract before OAuth handling. Preserve legacy finite and v2 revocable consent, original issuer and audience, and established client registration during Worker restart, execution pause and rollout flag removal or restoration. Keep access tokens finite and classify unsupported persisted contracts as INCOMPATIBLE_VERSION. Cases: `AUTH-001:mixed-consent-restart`.

**AUTH-002 — Consent and permissions.** [Integration, Owner]
- **AUTH-002.01** [Integration] Intersect Grant ceiling & Workspace policy at admission stamping browser envelopes (operations-v2), rejecting missing/unknown perms (SCOPE_DENIED) with 0 Grant union/broadening/model overrides; pending approvals bind Connector contract/perm revs, show label/ID/app-vs-OAuth perms/audience/client/redirect/code/expiry/digest secret-free & stay filter-visible if urgent; revoke/narrow/suspend immediately stops permits (I1,I2). Cases: `AUTH-002:development-profile`, `AUTH-002:approval-binding`.
- **AUTH-002.02** [Owner] client consent display & explicit ceiling expansion. Cases: `AUTH-007:client-interop`.

**AUTH-003 — Admission and effects.** [Unit, Integration, Browser]
- **AUTH-003.01** [Integration] Foreign/missing Target -> TARGET_NOT_FOUND (0 meta), owned stale gen -> STALE_TARGET, unbound -> deny, else PAUSED/TAB_OFFLINE; check scope/digest/policy/queue/budget/reserve/transition pre-admit, issue 1-use segment permit & recheck env/lease/doc/gens/deadline/caps/revs pre-effect (I2,I3,I4). Cases: `SCOPE-004:binding-fence`, `AUTH-003:revocation`, `SCOPE-007:original-operation-journal-proof`, `COMPUTE-002:restricted-sdk-controller-journal`.
- **AUTH-003.02** [Browser] Deny stale/revoked/mismatched authority pre-effect keeping Holds on partial/unknown outcomes. Cases: `SYS-002:controller-editor`, `SCOPE-006:browser-lease-lifecycle`.
- **AUTH-003.03** [Integration] Bind deterministic segment intents to admitted action order and exact read-view, retrieval, import or Save arguments. Bound consumption by the admitted effect count and deny an invalid request before sequence or permit history changes. Cases: `AUTH-003:admitted-segment-intent`.
- **AUTH-003.04** [Integration] For negotiated action proofs, bind every segment to its admitted batch action and prerequisites. Seal staged compute publication to its original target, operation, action, sequence, and exact byte digests inside the admitted write rules. Cases: `AUTH-003:staged-compute-action`.
- **AUTH-003.05** [Unit] Verify the original staged compute seal in the privileged store before accepting a write set, chunk or publication. Cases: `AUTH-003:private-compute-seal`.
- **AUTH-003.06** [Unit] Keep the original segment scope, sequence, intent and window immutable. Reject a different effect kind, repeat invocation, cancellation and expiry using the elapsed deadline, including after a wall-clock change. Cases: `AUTH-003:local-segment-deadline`, `AUTH-003:local-segment-cancellation`, `AUTH-003:local-segment-identity`.
- **AUTH-003.07** [Integration] Clamp the issued segment to the operation, original lease and five-second deadline. For a negotiated capture, claim one durable acquisition per segment and keep its identity and initial window on repeated verification. Cases: `AUTH-003:issued-segment-window`, `CAP-001:original-permit`.
- **AUTH-003.08** [Unit] Stage normal file publication before acquiring the permit. Recheck the original permit synchronously before invoking the native setter or submitting the staged root publication. An expired permit preserves staged data and forbids publication. Cases: `AUTH-003:local-native-publication-deadline`, `AUTH-003:local-scratch-publication-deadline`.
- **AUTH-003.09** [Unit] At the privileged capture handler, verify the original window immediately before captureTab. Use the same flight for post-image verification and reject a late final authorization before invoking Firefox. Cases: `AUTH-003:privileged-capture-deadline`.
- **AUTH-003.10** [Unit] Retain the original privileged publication window across proof refreshes. Reject expiry inside the root transaction and preserve the original root and staged bytes. Cases: `AUTH-003:privileged-publication-window`.
- **AUTH-003.11** [Browser] Reject a strict Firefox transaction through the ordinary root broker when it remains queued past the original publication deadline. Preserve the prior root and staged bytes. Cases: `AUTH-003:queued-firefox-publication`.
- **AUTH-003.12** [Unit] On a supporting peer, stage restricted compute bytes under the original read-view. Require the exact publication permit, byte seal and deadline before creating an effect. Cases: `AUTH-003:restricted-compute-prestage`.
- **AUTH-003.13** [Integration] On a supporting peer, bind preview effects to the admitted command and action index, the original operation and the observed source revision and preview document. Reject a substituted command, required revision or invocation digest before consuming the sequence. Cases: `AUTH-003:preview-intent-binding`.
- **AUTH-003.14** [Unit] Retain only the digest of the admitted preview command in the permit boundary and keep the original encoding for peers without negotiated preview intent. Cases: `AUTH-003:preview-intent-compatibility`.
- **AUTH-003.15** [Integration] On a supporting peer, require the exact staged file-publication digest and seal before consuming the permit. Standalone file writes must stay within the admitted destination and bind inline bytes. Cases: `AUTH-003:file-publication-binding`.
- **AUTH-003.16** [Unit] Grouped file writes preserve the admitted final paths and bytes. A newly created path removed within the group needs no deletion, and a transfer commit requires the exact admitted handle. Cases: `AUTH-003:grouped-file-publication`.
- **AUTH-003.17** [Unit] Validate and freeze restricted local preview, retrieval and import bytes under the exact preceding segment. Publish only under the next segment with the exact staged digest and original unexpired window. Cases: `AUTH-003:restricted-local-prestage`.
- **AUTH-003.18** [Integration] On supporting peers, the restricted writer finishes staging and digest validation before the controller requests preview-result, retrieval or import publication. Cases: `SCOPE-007:restricted-private-publication`.
- **AUTH-003.19** [Unit] Restrict an import stage to its admitted Slugs and source selectors. Require one matching current and immutable revision copy, including the receipt, for each Slug. Cases: `AUTH-003:restricted-import-scope`.
- **AUTH-003.20** [Integration] On supporting peers, seal preview-result, retrieval and import file digests to the exact admitted action and preceding segment. Reject absent, foreign or extra publication claims before consumption. The privileged writer verifies the retained seal and original window independently. Cases: `AUTH-003:result-publication-binding`, `SCOPE-007:restricted-private-publication`.
- **AUTH-003.21** [Unit] Encode identical current and archived import bytes with one digest per file on the segment wire. Preserve the exact archive namespace and reconstruct the full write set within the existing request limit. Cases: `AUTH-003:compact-result-publication`, `AUTH-003:restricted-local-prestage`.
- **AUTH-003.22** [Unit] The ordinary root broker verifies the staged Operation, exact consumed publication segment and original window under the current proof. A refreshed storage proof or local wall-clock rollback cannot extend the window of a queued transaction. Cases: `AUTH-003:ordinary-root-publication-fence`.
- **AUTH-003.23** [Unit] After Firefox returns captured pixels, revalidate the current Grant and exact original source, preview document and segment before disclosure. Verify within the original capture flight and elapsed deadline without acquiring a new permit. Cases: `AUTH-003:post-capture-authority`, `AUTH-003:post-capture-deadline`.
- **AUTH-003.24** [Unit] Recheck the original segment after the last awaited scope proof before invoking public POST, native Save or preview. A late or cancelled pre-invocation path preserves its evidence and cannot call the effect. Cases: `AUTH-003:post-window`, `AUTH-003:save-window`, `AUTH-003:preview-window`.
- **AUTH-003.25** [Unit] Pin the original elapsed deadline when the Controller first receives the valid window, before asynchronously checking its staged seal. A receipt without its original issuance cannot authorize an invocation. After possible invocation, reconcile the original journal without replacing the consumed segment. Cases: `AUTH-003:seal-original-window`, `AUTH-003:missing-original-issuance`, `AUTH-003:recover-original-segment`.

**AUTH-004 — Results and recovery.** [Integration]
- **AUTH-004.01** [Integration] Authorize operation_status/cancel_operation by original Connector/Grant/Workspace/gens & underlying op perm (no extra WRITE_SOURCE), even paused/offline; recheck pre-disclosure; revocation/reassignment blocks model access keeping operator receipts (I1,I6). Cases: `AUTH-004:original-scope`, `OP-002:projection-revocation`.

**AUTH-005 — Discovery.** [Integration]
- **AUTH-005.01** [Integration] `workspace_status` lists own Workspaces (0/paused/offline ok; suspended/revoked denied) via Registry `1-100` (50 def) keyset paging, hiding source/private revs sans READ_SOURCE; Target mode tags age/Epoch/gens (null+reason if unknown), requires live Target+READ_SOURCE for verifySource:true & sets `generator_info` `verifySaved=false` default (I1,I7,I8). Cases: `MCP-001:authenticated-wire`, `SCOPE-001:assigned-discovery`, `AUTH-005:target-discovery-honesty`.

**AUTH-006 — OAuth security and failure classification.** [Unit, Integration, Owner]
- **AUTH-006.01** [Unit] Enforce PKCE S256, state/issuer, HTTPS/loopback redirects, client/audience checks, DCR without Grant, exact sec->ms (`2^31-1 ms` & 2038) & tick-before-expiry vs at-expiry denial (I3). Cases: `AUTH-006:security-bounds`.
- **AUTH-006.02** [Integration] Enforce 60s code deadline, classify transient Registry/KV/net faults as retryable outages (never invalid_grant), enforce replay guard & non-revivable revocations (I4). Cases: `AUTH-006:code-expiry`, `AUTH-006:oauth-replay`.
- **AUTH-006.03** [Owner] 60s code TTL, refresh replay & client error handling. Cases: `AUTH-007:client-interop`.
- **AUTH-006.04** [Integration] Reserve a finite authorization deadline in the same Registry transaction that allocates the Grant before calling the OAuth SDK. Reclaim a provably unused reservation after expiry and restart. Require an indefinite lifetime marker on persistent v2 consent. Deny malformed finite v2 records and retain them for inspection outside the active quota. Cases: `AUTH-006:provisional-grant-expiry`, `AUTH-006:malformed-v2-grant`.
- **AUTH-006.05** [Integration] Seal an exchange after the pinned OAuth SDK persists its Grant and token. Recover a lost seal through positive evidence for the original SDK Grant and exact token generation. Commit the canonical fence before deleting a Grant after verified refresh-token revocation or confirmed code replay. Return a retryable error if the fence is unavailable. A token callback denial keeps its evidence until authoritative cleanup. Unknown-token and access-token-only revocation leave Grant state alone. Cases: `AUTH-006:sdk-exchange-seal`, `AUTH-006:sdk-revocation-fence`, `AUTH-006:sdk-code-replay-fence`.
- **AUTH-006.06** [Integration] Account for pending codes and sealed consent separately. Reserve active capacity before an initial SDK exchange and return a retryable outage when it cannot be held. Reclaim up to 100 provably unused code reservations after expiry without restoring their authority. Rebuild the quota projection in bounded batches from retained Grants and detect compatible earlier writes. Cases: `AUTH-006:grant-quota-race`, `AUTH-006:grant-quota-backfill`, `AUTH-006:abandoned-code-capacity`.
- **AUTH-006.07** [Unit] Classify only valid unexpired provisional reservations, durable exchanges and sealed or historical consent in the corresponding quota. Exclude malformed v2 or revoked Grant metadata and retain the original records. Cases: `AUTH-006:grant-quota-classification`.
- **AUTH-006.08** [Integration] Failed or unacknowledged SDK Grant and access-token writes return a retryable outage without offering credentials. An ambiguous initial exchange retains its original reservation and requires positive evidence before sealing. An interrupted refresh retains the original consent and uses the SDK’s existing refresh recovery. Cases: `AUTH-006:initial-sdk-put-boundaries`, `AUTH-006:refresh-sdk-put-boundaries`.
- **AUTH-006.09** [Unit] Classify provisional expiry, finite consent expiry, revoked retention and SDK repair separately. Keep unresolved SDK exchanges and retained recovery metadata available for inspection. Cases: `AUTH-006:grant-lifecycle-deadlines`.
- **AUTH-006.10** [Integration] Rebuild the durable lifecycle schedule in bounded cold batches. Detect earlier compatible writers independently of prior projections. Reap an expired current-Epoch reservation by alarm without trusting an unverified Epoch. Cases: `AUTH-006:grant-lifecycle-schedule`.
- **AUTH-006.11** [Unit] Limit new authorization allocations by registered client, recognized origin class and installation in one bounded 60-second window. Return `QUOTA_EXCEEDED` and `Retry-After` on saturation. Cases: `AUTH-006:approval-allocation-scope`.
- **AUTH-006.12** [Integration] Use the same Grant lifecycle for quota and execution authorization. Provisional and unsealed Grants cannot authorize execution or refresh. Preserve pre-hook consent and its original credentials through restart and the next valid SDK refresh. Cases: `AUTH-006:grant-lifecycle-authority`.

**AUTH-007 — Grant retention and presentation.** [Integration, Owner]
- **AUTH-007.01** [Integration] Default 1,000 active Grants (1-100,000 config, QUOTA_EXCEEDED keeping existing & bounded scans); 0 idle TTL (31/91/366+d, restarts, 0 Workspaces, transitions, pause, suspend, quota faults); missing/purged denies; commit revoke pre-ACK keeping SDK-fail evidence/Holds & fencing all routes; display meta secret-free, single revoke confirm (0 calls on cancel) & readback lost ACK (I2,I6,I7,I8). Cases: `AUTH-007:grant-budget`, `AUTH-007:persistent-renewal`, `AUTH-007:revocation-fences`, `AUTH-007:grant-presentation`, `AUTH-007:revoke-uncertain`.
- **AUTH-007.02** [Owner] max TTL, multi-day refresh, multi-audience shared client, two-chat isolation & image delivery. Cases: `AUTH-007:client-interop`.

**AUTH-008 — Pairing, OAuth transaction and recovery.** [Integration, Browser, Owner]
- **AUTH-008.01** [Integration] Pair once over HTTPS + >=32B consumed BOOTSTRAP_SECRET -> admin cred once (digest stored) + exec cred (0 replay/secret-change reset); gateway recovery uses recovery cred + confirm rotating creds, revoking Grants/leases, unbinding/pausing & keeping inert old Bindings; cap approvals at 100 (`QUEUE_FULL`), store >=256b handle digests & enforce 300s approval, 60s code, 1-use callback (302 != auth; incl lost ACK), same-origin/0-CORS `/authorize/complete`, pre-issue revoke on fail & SDK-callback CSP (I1,I5,I6,I7). Cases: `AUTH-008:bootstrap-pairing`, `AUTH-008:recovery-rotation`, `AUTH-006:oauth-replay`, `AUTH-008:approval-lifecycle`.
- **AUTH-008.02** [Browser] Block page/external origins on pairing/admin/lease routes; qualify manager/launcher pairing. Cases: `SYS-003:preview-message`, `SYS-003:console-credentials`.
- **AUTH-008.03** [Owner] OAuth redirect, lost-response recovery & secret rotation. Cases: `AUTH-007:client-interop`.
- **AUTH-008.04** [Integration] Authorized recovery records prior credential hashes and revokes affected legacy and Connector-scoped Grants in the same decision as rotation. It fences revoked browser leases and tickets while preserving consent and exact terminal receipts. Bounded metadata repair changes only Grants with provably superseded epochs and preserves credentials and SDK evidence. Grant history shows unavailable authority when an epoch is superseded or unverified. Cases: `AUTH-008:mixed-credential-recovery`, `AUTH-008:historical-recovery-repair`, `AUTH-008:recovery-grant-presentation`, `AUTH-008:recovery-notification-fence`.
- **AUTH-008.05** [Integration] Reuse an unexpired exact pending authorization without increasing capacity or its deadline. Permit approval and completion during allocation saturation. Emit zero CORS headers on completion responses and preflights. Reject a noncanonical issuer before allocating consent. Cases: `AUTH-008:approval-allocation-and-completion`, `AUTH-008:approval-lifecycle`.


## Workspace lifecycle (SCOPE)

**SCOPE-001 — Assignment index and writer.** [Integration]
- **SCOPE-001.01** [Integration] Default 50 Connectors & 50 Workspaces (higher requires tests); atomically update Connector->Workspace index, relation, gens & receipt; enforce <=1 writable Binding/Workspace & installation-wide Generator ID reservation across Draft IDs (no takeover) (I2,I7). Cases: `SCOPE-001:assigned-discovery`, `SCOPE-001:writer-reservation`.

**SCOPE-002 — Management intent.** [Integration, Browser]
- **SCOPE-002.01** [Integration] Rebind swaps Binding on same Workspace/Connector keeping Grant; Transfer swaps Connector keeping clean Binding on explicit choice & 0 Holds; Detach clears Binding; Unassign clears Connector; check admin cred, revs, 128b key & digest (I1). Cases: `SCOPE-004:binding-fence`, `SCOPE-002:management-ops`.
- **SCOPE-002.02** [Browser] Prove dest from active top editor + installation cred (never Slug), keep draft without Save & show old/new IDs + Connector pre-confirm (I6). Cases: `SYS-003:console-credentials`, `SYS-002:controller-editor`.

**SCOPE-003 — Transition guards and outcomes.** [Unit, Integration]
- **SCOPE-003.01** [Integration] Clean idle commits via CAS, admit-fence, settle, gen/Epoch bump & old-lease drop (CONNECTING pre-claim); queued drains/cancels NONE; active/permit/outbox/Hold blocks (TRANSITION_BLOCKED); stale/reserved CAS rejects; Transfer/Unassign bump assignmentGeneration+bindingGeneration+Epoch with 0 inherited results/scratch; post-commit claim fail keeps new Binding; lost ACK/restart resumes idempotently sans replay (I2,I4,I6). Cases: `SCOPE-004:binding-fence`, `SCOPE-003:transition-guards`, `SCOPE-003:transition-recovery`.
- **SCOPE-003.02** [Unit] Dirty/unknown source needs explicit dirty acknowledgement & confirm keeping prior state on cancel. Cases: `SCOPE-003:dirty-confirmation`.

**SCOPE-004 — Transition fencing.** [Integration]
- **SCOPE-004.01** [Integration] Persist transition token & fence admissions pre-await (0 Registry TX over await); recheck revs/gens/permits/reservations at commit; ban rollback over consumed permits & post-commit (I2,I4). Cases: `SCOPE-004:binding-fence`.

**SCOPE-005 — Retirement and preservation.** [Integration, Browser]
- **SCOPE-005.01** [Integration] Console retires legacy config via `POST /api/v1/admin/legacy/reset` (expectedRevision + idempotency key) keeping pairing/current/native bytes; seal Holds under original scope/DO/op IDs + read-only readers; fresh installs start at current version tags, 0 legacy routes/Resource seeds & consent; incompatible builds keep local recovery blocking remote writes; reject bootstrap reuse (`BOOTSTRAP_CONSUMED`) requiring recovery cred (I1,I3,I4,I6). Cases: `SCOPE-005:retirement-atomic`, `SCOPE-005:retirement-failure`, `SCOPE-005:sealed-recovery`, `SCOPE-005:fresh-install`, `SCOPE-005:activation-denial`, `SCOPE-005:bootstrap-recovery`.
- **SCOPE-005.02** [Browser] Pair explicitly, check prior writer stopped (dual writers fail closed) & offer offline export of old local bytes/ops/Holds with provenance/digests (I5,I6). Cases: `SYS-001:firefox-lifecycle`.

**SCOPE-006 — Lease lifecycle.** [Unit, Integration, Browser]
- **SCOPE-006.01** [Integration] <=1 lease/Workspace, per-doc random tabInstanceId (never cloned sessionStorage), gateway expiry (60s heartbeat, 180s TTL), Epoch bump on reload, credentials:omit/redirect:error HTTPS/WSS & 1-use scoped advisory WS tickets with HTTP authoritative (I2,I7). Cases: `SCOPE-004:binding-fence`, `SCOPE-006:lease-fencing`.
- **SCOPE-006.02** [Browser] Probe editor <=20s claiming unique bound ID; Stop sets scoped no-autoresume marker until Reconnect; unload releases lease while nav/changed draftId/post-deadline sleep fences old exec (I2,I6). Cases: `SYS-001:firefox-lifecycle`, `SCOPE-006:browser-lease-lifecycle`, `PREVIEW-004:packaged-diagnostics`.
- **SCOPE-006.03** [Unit] Bind attach preflight to the connection generation before the first await. If the captured connection retires while preflight waits, the obsolete attempt cannot claim a lease or publish connection state. Failed or overlapping preflights preserve the working connection status while its lease remains valid. Cases: `SCOPE-006:preflight-generation`, `SCOPE-006:preserve-working-connection`.

**SCOPE-007 — Scoped privileged local storage.** [Unit, Integration, Browser]
- **SCOPE-007.01** [Unit] Derive pairing/installation/Connector/Workspace/gens/Epoch/native ID from verified sender/doc + authority; gate get/set/delete/list on fresh post-await proofs (0 positive cache; revoke halts writes keeping committed state; unbind/pairing-change/fail/restart drops session blocking pending bind/proof); bind paging to scope; isolate offline recovery & Op journaling; enforce single-publisher sessions & post-auth transfer deadlines (I1,I2,I4,I5,I6,I7). Cases: `SCOPE-007:derived-scope`, `SCOPE-007:foreign-storage`, `SCOPE-007:scope-revocation`, `SCOPE-007:wrong-document`, `SCOPE-007:stale-authority`, `SCOPE-007:fresh-proof`, `SCOPE-007:pre-post-proof`, `SCOPE-007:proof-failure`, `SCOPE-007:revoked-read`, `SCOPE-007:pre-effect-installation-fence`, `SCOPE-007:committed-write-uncertain`, `SCOPE-007:pairing-fence`, `SCOPE-007:background-restart`, `SCOPE-007:pending-proof`, `SCOPE-007:pending-bind`, `STORE-003:bounded-key-pagination`, `STORE-003:stale-key-pagination`, `SCOPE-007:exact-journal-transition`, `SCOPE-007:journal-installation-fence`, `SCOPE-007:restricted-publication-ownership`, `SCOPE-007:private-staging-deadline`.
- **SCOPE-007.02** [Integration] Restricted exec/journal/stage/publish grants 0 READ_SOURCE; batch proofs only inside authorized segments (I1). Cases: `SCOPE-007:original-operation-journal-proof`, `COMPUTE-002:restricted-sdk-controller-journal`, `SCOPE-007:restricted-publication-proof`, `SCOPE-007:restricted-scratch-sdk`, `SCOPE-007:restricted-private-publication`, `SCOPE-007:storage-proof-cost`.
- **SCOPE-007.03** [Browser] privileged storage, revocation & offline recovery across unload & restart. Cases: `SYS-001:firefox-lifecycle`, `SCOPE-006:browser-lease-lifecycle`.
- **SCOPE-007.04** [Unit] Keep staged Operation and Binding identity independent of proof expiry. Acquire and verify each replacement proof against the same authenticated scope and intent. Pin the proof to the transaction at invocation and validate it again inside the transaction. Fresh postflight verifies a committed result without changing its original authorization. Preserve the stage creation deadline. Cases: `SCOPE-007:staging-proof-renewal`, `SCOPE-007:maintenance-proof-renewal`.
- **SCOPE-007.05** [Unit] Sign and verify source archives in the background under current approved pairing and exact Binding authority. Preserve the original signing key and deny generic reads, writes, deletes and enumeration. Cases: `SCOPE-007:background-archive-signing`.
- **SCOPE-007.06** [Unit] Read, record and clear Workspace Stop through the dedicated background command under the exact approved pairing and verified active document. Deny generic access to Stop keys and preserve the conservative interpretation of an older marker. Cases: `SCOPE-007:background-workspace-stop`.
- **SCOPE-007.07** [Unit] Retain, list and retire exact Workspace transition locators through the dedicated background command. Deny generic access, reject conflicting reuse, and preserve malformed retained records for recovery. Cases: `SCOPE-007:background-workspace-transitions`.
- **SCOPE-007.08** [Unit] Keep the persisted Gateway credentials in background-only storage. Accept closed Gateway commands from the verified current editor document. Bind authenticated requests to the observed pairing generation and keep pairing and recovery responses private. Cases: `SCOPE-007:background-gateway-control`, `SCOPE-007:private-pairing-keys`.
- **SCOPE-007.09** [Unit] Expose only current, recognized compatibility aliases through the generic broker. Preserve the stable Binding lifecycle record and retain retired aliases for authenticated recovery. Cases: `SCOPE-007:retired-compatibility`.
- **SCOPE-007.10** [Integration] Authenticate the versioned Firefox background ingress using the existing installation credentials and lease checks. Keep background requests outside page CORS. Advertise the supported version on public liveness before the XPI sends any credentials. Cases: `SCOPE-007:background-gateway-ingress`.
- **SCOPE-007.11** [Unit] Share the exact lease-release result between the original Firefox Port and explicit teardown. Require an affirmative Gateway acknowledgement. Report unavailable or negative replies as unconfirmed. Keep release active if the Port cannot send its suppression acknowledgement. Cases: `SCOPE-007:background-release-confirmation`, `SCOPE-007:failed-suppression-ack`.


## Public MCP contract (MCP)

**MCP-001 — Single validated catalog.** [Unit, Integration, Owner]
- **MCP-001.01** [Integration] Expose only the 19 tools in `development-v2.ts` (workspace_status, generator_info, read, write, delete, rename, list_files, page_refresh, page_eval, preview_diagnostics, set_viewport_size, capture_page_image, execute_js, fetch_url, fetch_generator, save_generator, operation_status, cancel_operation, batch) matching SDK unions (I3). Cases: `MCP-001:authenticated-wire`.
- **MCP-001.02** [Unit] Reject bad fields/enums, ambiguous unions, invalid Unicode/base64, depth >16 or >16,384 nodes & oversized inputs at Worker & browser preserving runtime refinements (I7). Cases: `MCP-001:closed-input`, `MCP-001:bounded-input`.
- **MCP-001.03** [Owner] client lists all 19 tools with truthful annotations. Cases: `SYS-005:catalog-refresh`.
- **MCP-001.04** [Unit] Share policy-independent validation across standalone calls, batches and browser revalidation. Reject invalid URLs, colliding paths, malformed capture combinations and oversized UTF-8 POST bodies. The browser checks the operator’s current approved hosts at execution. The advertised capture and discovery schemas enforce the same input branches as runtime. Cases: `MCP-001:shared-semantic-validation`, `MCP-001:canonical-input-branches`.

**MCP-002 — Tool authorization and effect contract.** [Unit, Integration]
- **MCP-002.01** [Unit] Enforce requiredPermissionsV2 & filesystemV2Permissions (operationKey on effects, 0 implicit Save), Development consent (`READ_SOURCE, WRITE_SOURCE, PREVIEW_CONTROL, COMPUTE, CAPTURE_PREVIEW`) vs opt-ins (`PREVIEW_EXECUTE, FETCH_PUBLIC, FETCH_POST, SAVE`), 0 `EXPORT_ARTIFACT->CAPTURE_PREVIEW` promotion & homogeneous fetch_url.requests (`1–8` GET or `minItems=maxItems=1` POST) (I1,I3). Cases: `MCP-002:permission-ceiling`, `MCP-002:fetch-url-schema`.
- **MCP-002.02** [Integration] Enforce Grant/Workspace ceilings across restricted profiles without escalation. Cases: `SCOPE-007:original-operation-journal-proof`.

**MCP-003 — Delivery representation.** [Integration, Owner]
- **MCP-003.01** [Integration] Return MCP image blocks + structured payload (`contractVersion=2`, Target, operationId, serverTimeMs, phase, effectState, error/recovery) + bounded text minus dup base64/raw errors/secrets; separate validation/exec/projection errors (I5,I8). Cases: `MCP-001:authenticated-wire`, `OP-002:projection-revocation`.
- **MCP-003.02** [Owner] client rendering of structured output, errors & images. Cases: `CAP-003:owner-rendering`.


## Operations and result delivery (OP)

**OP-001 — Idempotent admission.** [Unit, Integration]
- **OP-001.01** [Unit] Check `k2.<issuedAtUnixMs>.<uuidv4>` (<=56 chars) against retained keys before unseen age check (`<=15m` past, `<=60s` future vs serverTimeMs, else OPERATION_KEY_EXPIRED) (I3,I7). Cases: `OP-001:key-validation`.
- **OP-001.02** [Integration] Dedup `(connectorId, grantId, target, operationKey)` by args digest excluding waitMs: match returns status, mismatch -> IDEMPOTENCY_CONFLICT, foreign denied; retain across admission/retention/Holds (I4). Cases: `OP-001:receipt-retry`.
- **OP-001.03** [Integration] Store a versioned effect plan with each new admission. Include the exact Target, Epoch, permission ceiling, action positions, allowed destinations and intent digests. Preserve the plan across delivery retries and terminal persistence. Persist the original dispatch attempt before contacting the Registry. Bind its consumed identity to the plan, original authority and deadline. Accept an exact retry without exposing another executable operation. Reject segment kinds outside the consumed plan before advancing the sequence. Cases: `OP-001:durable-effect-plan`.
- **OP-001.04** [Integration] Check the consumed dispatch scope and original required permissions before issuing a segment. Exercise the forbidden kinds for each tool and batch action. A rejected scope, action, digest or sequence leaves the original permit history, action cursor and deadline windows unchanged, including after earlier actions consume a segment. Cases: `OP-001:forbidden-segment-history`, `OP-001:composite-segment-history`.
- **OP-001.05** [Unit] Derive generator effect risk from the sealed plan. Distinguish read-only work, transient viewport work, and mutation-capable work. Capture has separate privacy authority. A destination publication, arbitrary preview evaluation, or declared write makes its plan mutation-capable. Cases: `OP-001:sealed-plan-effect-risk`.

**OP-002 — Durable outcome and projection.** [Unit, Integration]
- **OP-002.01** [Integration] Project phase (ADMITTED, DISPATCHED, RUNNING, SUCCEEDED, REJECTED, CANCELLED, PARTIAL, UNKNOWN) + effectState (NONE, KNOWN, PARTIAL, UNKNOWN) from browser status/effectState (`POSSIBLE->UNKNOWN`, `VERIFIED->KNOWN`) keeping status alias & data immutable post-terminal; pre-admit -> `operationId:null`, lost ACK -> nonretryable UNKNOWN, 512/256/192 KiB caps -> TOO_LARGE/EXPIRED/UNAVAILABLE & late reports stay non-overwriting evidence cleared only by Hold receipt (I4,I6,I7,I8). Cases: `OP-002:controller-effect-receipt`, `OP-002:receipt-expiry`, `OP-002:projection-revocation`, `OP-002:late-evidence-reconcile`.
- **OP-002.02** [Integration] Distinguish committed admission, definite pre-effect rejection and uncertain admission or cancellation delivery. Keep status lookup errors separate from execution outcomes. Preserve terminal phase and effect alongside a recorded result-unavailability reason. If result access is revoked after admission, report the observed admission and withhold the Operation ID and payload. Cases: `OP-002:admission-delivery-outcome`, `OP-002:admission-delivery-revocation`.
- **OP-002.03** [Integration] For scoped status and cancellation, look up the minimum exact original Operation authority. Verify the current Grant and Binding with the Registry before loading the original arguments or result. Revalidate the exact authority on wake and before releasing hydrated images. Cases: `OP-002:authorize-before-payload`, `OP-002:projection-revocation`.
- **OP-002.04** [Unit] Record trusted invocation and verified publication progress before optional output formatting. Preserve the planned revision and the strongest known effect when writing a receipt or serializing the result fails. Worker errors before host publication cannot assert a privileged effect. Cases: `OP-002:verified-effect-after-fault`, `OP-002:untrusted-effect-code`, `OP-002:verified-native-receipt-readback`, `OP-002:verified-save-receipt`.
- **OP-002.05** [Integration] Report admission outcomes for verified Workspace status. A rejected new call creates no Operation. A rejected status or cancellation cannot advance pending terminal delivery. Cases: `OP-002:verified-status-admission`, `OP-002:classified-rejection`, `OP-002:denied-lookup-no-delivery`.
- **OP-002.06** [Unit] Preserve verified partial progress and uncertain publication in Operator restore and staged import. Reopen a stage only after proof of non-invocation. Retain the fixed cause of a native Save challenge or conflict after invocation and require reconciliation before a new Save. Cases: `OP-002:operator-effect-progress`, `OP-002:operator-import-non-invocation`, `OP-002:native-save-cause`, `OP-002:controller-save-cause`.
- **OP-002.07** [Unit] Recover an interrupted staged import only from its original, independently verified publication receipt in the exact Binding and Epoch. Identical file contents or another stage's receipt cannot settle it. Reconciliation cannot publish the file again. Cases: `OP-002:exact-private-import-recovery`.
- **OP-002.08** [Integration] Keep digest-addressed late observations separate from the immutable canonical terminal receipt. Exact retries acknowledge the original observation. The protected allocation retains the first rejected digest when the body budget is full. Only authorized recovery can retrieve an individual late body. Cases: `OP-002:append-only-late-evidence`.
- **OP-002.09** [Unit] Reserve late-evidence capacity in the original Workspace before effects. Exhaustion preserves existing evidence and blocks new effects until exact resolution. Legacy observations retain their original bytes and record that the observation time is unavailable. Cases: `OP-002:late-evidence-capacity`, `OP-002:predecessor-evidence-capacity`.
- **OP-002.10** [Unit] Reserve one bounded observation in the Firefox outbox before execution. If recovery sends a synthesized uncertain receipt, accept later evidence from the original authenticated document with the exact retained progress. Keep the primary receipt and preserve any unacknowledged body across restart and capacity rejection for exact Operator recovery. Cases: `OP-002:recovered-outbox-late-evidence`, `OP-002:owner-export-late-body`.
- **OP-002.11** [Integration] If an exact scoped Operation key outlives its retired summary, return the recorded terminal phase and effect alongside unavailable result bytes. A historical key without a verified terminal receipt still identifies its original admission and leaves the terminal phase unspecified. Replaying the key cannot admit another Operation. Cases: `OP-002:retired-summary-original-key`.
- **OP-002.12** [Integration] Apply ordinary payload and summary retention from the canonical terminal time or the later verified Operator resolution time. Pending delivery and unresolved protected evidence stay eligible for recovery. Expiry preserves the canonical phase and resolution metadata until the summary retires. Cases: `OP-002:canonical-retention-clock`.
- **OP-002.13** [Unit] Re-verify a predecessor’s prepared retention projection before switching operation storage authority. Preserve the canonical receipt and retain historical uncertain records whose resolution time cannot be verified. Cases: `OP-002:retention-clock-predecessor`.
- **OP-002.14** [Integration] Inventory retained predecessor observations in bounded, restartable administrator steps under the current Workspace revision. Preserve the original receipt and raw observation. Verify the append-only recovery copy against its original scope and body, record that the predecessor did not retain an observation time, and commit its inventory cursor only with the verified evidence. Cases: `OP-002:predecessor-late-evidence`.

**OP-003 — Execution lifecycle.** [Unit, Integration, Browser]
- **OP-003.01** [Integration] Cap 8 queued / 1 active op/Workspace, deadlines (30s def, 1h max), 1-use dispatch permit, restart R/O outbox resume, alarm expiry (UNKNOWN, <=60s backoff), dup-ACK Activity idempotency & retention (7d/1000 summary, 10m/`8 MiB` results, Holds unevictable) (I6,I7). Cases: `OP-003:restart-outbox`, `OP-003:browser-terminal-ack`.
- **OP-003.02** [Browser] Persist intent/checkpoint pre-effect, recheck deadline/cancel/identity/lease pre-commit, require 2 matching snapshots locally, cap proven no-effect read retries at 2 & propagate cancel cleanly (I2,I4). Cases: `SYS-001:firefox-lifecycle`, `SYS-002:controller-editor`, `COMPUTE-004:packaged-budgets`.

- **OP-003.03** [Integration] Negotiate completion receipt version 1 while retaining the previous wire format for earlier packages. Bind the credential digest to the original RUNNING transition and accept completion only for the recorded Operation, document and intent. Preserve an existing UNKNOWN outcome when a late observation arrives. Expire the delivery credential 24 hours after the original deadline while preserving operator access to retained evidence. Cases: `OP-003:completion-authority`, `OP-003:browser-terminal-ack`.
- **OP-003.04** [Browser] Reserve the exact Binding record and record acceptance of the original RUNNING transition before invoking the effect. Persist the original terminal evidence before delivery, retry it via the privileged Firefox alarm across restart and retain the exact acknowledgement digest with the journal metadata. Cases: `OP-003:completion-firefox-restart`, `OP-003:completion-firefox-deadline`.
- **OP-003.05** [Unit] Reconstruct only terminal evidence from the original durable journal after a restart. Preserve independently verified POST and grouped publication effects. Retain contradictory start evidence for operator recovery. Cases: `OP-003:completion-restart-progress`.
- **OP-003.06** [Unit] After a lost background acknowledgement, retry the same bounded terminal record. Accept an exact duplicate after acknowledgement and compaction without another delivery. Reject changes to its result or metadata. Cases: `OP-003:completion-local-ack`.
- **OP-003.07** [Unit] Serialize privileged completion alarm writes. A later wake cannot overrule an earlier pending receipt, and a lost alarm registration can repeat the same wake without changing the receipt. Cases: `OP-003:completion-alarm-retry`.
- **OP-003.08** [Unit] A completion cannot weaken independently verified POST or grouped publication evidence already in the original journal. Preserve the strongest effect when formatting the terminal projection. Cases: `OP-003:completion-restart-progress`, `OP-003:monotonic-terminal-effect`.
- **OP-003.09** [Unit] Retain contradictory completion evidence for operator recovery. Such records cannot repeatedly take the delivery slots of independently valid receipts after restart. Cases: `OP-003:completion-owner-hold`.
- **OP-003.10** [Unit] Budget the terminal record against the combined journal and result size. Omit an oversized optional result while retaining the terminal phase, verified effect, and original progress. Cases: `OP-003:bounded-terminal-journal`.
- **OP-003.11** [Integration] Apply the same generator Hold rule to Workspace, Registry, Activity, and Operator recovery. Preserve a sealed read-only uncertain receipt without preventing a replacement writer. A possibly exposed mutation or a historical receipt without read-only proof retains its Hold. Cases: `OP-003:sealed-plan-hold-policy`, `OP-006:exposed-hold-restart`.
- **OP-003.12** [Integration] A timed-out proven read-only execution records `REJECTED` with `NONE`, retains the original admitted identity and reports unavailable output. A later matching observation keeps its independent digest. Cases: `PERF-003:lifecycle-budget`.
- **OP-003.13** [Integration] Workspace admission reserves one terminal delivery slot per live Operation within the 128-slot limit. Terminal settlement converts this reservation atomically. When admission reaches the limit, already admitted Operations can settle and pending receipts can drain. Cases: `OP-003:terminal-capacity-legacy`, `OP-003:terminal-capacity-native`.
- **OP-003.14** [Unit] Workspace tracks possible Holds from active Operations within the separate 128-slot Hold limit. An active Operation with verified read-only or viewport risk needs no Hold slot. When retained risk is unavailable, the original terminal Hold policy controls the reservation. Cases: `OP-003:hold-capacity-legacy`, `OP-003:hold-capacity-native`.
- **OP-003.15** [Unit] Firefox retains a compacted receipt for Operator recovery when its retained acknowledgement is malformed. The absence of the original journal cannot authorize retirement of that receipt. Cases: `OP-003:completion-summary-recovery`.
- **OP-003.16** [Integration] An inherited Workspace terminal backlog above the admission cap drains across restart while already admitted Operations can still settle. Admission resumes when capacity is available. Cases: `OP-003:terminal-overflow-legacy`, `OP-003:terminal-overflow-native`.
- **OP-003.17** [Unit] Firefox accepts an exact completion acknowledgement only when it identifies one disposition: canonical terminal acceptance (observation acceptance omitted or false), or late observation acceptance (terminal acceptance false). Contradictory or malformed dispositions leave the original receipt unacknowledged, unmodified and retryable. Late observation acceptance cannot authorize ordinary terminal compaction. Cases: `OP-003:exclusive-completion-ack`.

**OP-004 — Bounded delivery wait.** [Unit, Integration]
- **OP-004.01** [Unit] Subscribe before durable recheck freeing immediately on terminal notify/recheck; bound/clean observers on terminal/deadline/abort/error/cap reclaiming expired slots without polling (I7). Cases: `OP-004:subscribe-recheck`, `OP-004:immediate-recheck`, `OP-004:bounded-cleanup`, `OP-004:recheck-failure`, `OP-004:abandoned-observer-expiry`.
- **OP-004.02** [Integration] Check waitMs `0-10000` (`5000` default, 0 immediate); wake concurrent ID/key waiters on original Op with 0 exec spawn, deadline extend, held TX, SQL poll or chat state; detach disconnect sans cancel; re-auth scope on wake; survive restarts; match direct/status image ACLs & bytes (I1,I6,I7). Cases: `OP-004:sdk-default-timeout-wake-cancel`, `OP-004:sdk-restart-durable-delivery`, `OP-004:sdk-wait-cost-revocation`, `OP-004:sdk-disconnect-deadline`, `OP-004:sdk-image-parity`.

**OP-005 — Batch composition.** [Unit, Integration, Browser]
- **OP-005.01** [Unit] Allow 1–32 ordered actions (id 1–64 ASCII, <=4 captures; ban nested batch, status/cancel, admin, staged transfer, POST, Save & nested Target/key/delivery fields); preflight full plan pre-effect & fence journal steps / storage uncertainty (I3,I4). Cases: `OP-005:batch-preflight`, `OP-005:batch-journal-step-fence`, `OP-005:storage-effect-uncertainty`.
- **OP-005.02** [Integration] Stop on 1st fail; merge adjacent writes with <=1 checkpoint/segment (`base:previous` only on consecutive same-segment writes, never with explicit rev); report done/failed/skipped/uncertain steps in `192 KiB` ledger (I4,I7). Cases: `COMPUTE-002:restricted-sdk-controller-journal`, `OP-005:batch-execution`.
- **OP-005.03** [Browser] ordered batch execution, uncommitted discard on fail & prior receipt retention. Cases: `COMPUTE-003:packaged-publication`.
- **OP-005.04** [Unit] Record one immutable receipt for the exact grouped publication before replacing any staged member receipt. Keep verified and uncertain path outcomes when an independent journal or result step fails. A discarded leading action must preserve a committed later action in the same group. Cases: `OP-005:group-publication-progress`, `OP-005:group-publication-receipt`, `OP-005:native-publication-progress`.

**OP-006 — Segment permits.** [Integration, Browser]
- **OP-006.01** [Integration] Bind plan scope/ceiling/digest/deadline (`sequence 0-127`, 5s consume window); 1-use read-view permit avoids N gateway calls while every native publish, effectful preview, POST, capture & Save uses fresh revalidated permit (I2). Cases: `OP-006:lost-permit-ack`.
- **OP-006.02** [Browser] Revoked/expired mid-compute permits discard staged writes keeping prior committed steps. Cases: `COMPUTE-003:packaged-publication`.
- **OP-006.03** [Integration] Persist possible browser exposure at the durable dispatch boundary. A lost Registry permit acknowledgement before that boundary under explicit non-exposure proof produces a no-effect terminal rejection and releases the exact reservation through normal completion. Missing historical evidence or possible exposure preserves the original unresolved effect. Cases: `OP-006:lost-permit-ack`, `OP-006:exposed-hold-restart`.
- **OP-006.04** [Integration] Retain the exact consumed permit and terminal receipt digest with an uncertain terminal notice when its original Workspace, Target, Connector, Grant, Binding revision, Epoch and sealed plan agree. Keep the witness outside Activity and preserve the original outcome and reservation. Cases: `OP-006:uncertain-dispatch-witness`.


## Filesystem and native consistency (FS)

**FS-001 — Namespace, path and bytes.** [Unit, Integration]
- **FS-001.01** [Unit] Check canonical paths (`paths.ts`: panels `main.pjs`/`index.html` R/replace; R/W `src/` & `scratch/`; R/O `imports/<slug>/`; `[A-Za-z0-9][A-Za-z0-9._-]*` segs) blocking traversal/`\`/aliases/ctrls/bad Unicode/case clashes & exact binary/0B/BOM replacement (I3,I6). Cases: `FS-001:invalid-paths`, `ID-003:exact-bytes`.
- **FS-001.02** [Integration] Ban recursive delete, dir rename, cross-ns move, swaps/cycles/dups & MIME trust; keep 0B files, leading UTF-8 BOM & strict UTF-8 with readback proof (I6). Cases: `FS-001:gateway-bytes`.
- **FS-001.03** [Unit] Normalize native and public source manifests to sorted canonical paths, declared byte sizes and stable metadata. Reject path collisions and retain exact zero-byte and binary assets. Invalid listing or text data remains unchanged in its original source. Cases: `FS-001:canonical-native-manifest`, `FS-001:canonical-public-manifest`.
- **FS-001.04** [Unit] Validate guest paths through the 512-character Workspace path contract. Reject unpaired UTF-16 surrogates and case or file/directory conflicts before publishing guest writes. Cases: `FS-001:guest-source-validation`.
- **FS-001.05** [Unit] Allow the operator to export the bounded original invalid native listing from an owned, exact editor. Preserve the observed ordering and code units. Keep the evidence out of source revision, file reads and write authority. Cases: `FS-001:raw-native-manifest-evidence`.
- **FS-001.06** [Unit] Serve a current private Base64 range through a fixed storage command. Verify the exact immutable manifest and only its intersecting chunks, obtain fresh scope proofs before reading and before disclosure, and retain the original reader for roots without a manifest digest (I4,I5,I6,I7). Cases: `FS-001:private-range-bounds`, `FS-001:private-range-proof`.
- **FS-001.07** [Unit] For a read containing only private Base64 ranges, resolve the manifest in the background without transferring it to the editor. Pin the first manifest and local revision across every selected range, including missing files, and withhold the response if that view changes. Cases: `FS-001:private-range-original-manifest`, `FS-001:private-range-proof`.

**FS-002 — Preconditions and inline writes.** [Unit, Integration, Browser]
- **FS-002.01** [Unit] Need ifAbsent (create) or ifSha256/expectedRevision (update/del/rename; mutex; mixed native+local needs both; absent dest); cap 1-64 items, path <=512, inline <=512 Ki CU, valid UTF-16 & canonical b64 (I3,I7). Cases: `FS-002:atomic-preflight`.
- **FS-002.02** [Integration] Preflight statically at ingress & controller so trailing fails never partially write; report partial native fails as PARTIAL/UNKNOWN. Cases: `FS-002:gateway-preflight`.
- **FS-002.03** [Browser] Run verified writes/readbacks on packaged fixture. Cases: `FS-005:packaged-transfer`, `SYS-001:firefox-lifecycle`.

**FS-003 — Bounded selected reads.** [Unit, Integration, Browser]
- **FS-003.01** [Unit] Cap 1–64 paths (UTF-8 default; base64 binary), bytes `0–16 MiB` len `1–192 KiB`, lines `1–16 MiB` count `1–2,000`, UTF-8 bounds & digest-pinned continuations (STALE_REVISION on change) (I7). Cases: `FS-003:bounded-range`.
- **FS-003.02** [Integration] Panel reads emit 0 src/ reads; src/ reads inspect only requested files in 1 consistent view (I8). Cases: `FS-003:gateway-read`.
- **FS-003.03** [Unit] Verify the private manifest digest under the original list Operation and return only the selected bounded page, without reading any file chunks. Revalidate authority and the manifest before returning metadata. Keep legacy listing cursors usable and reject a versioned cursor when its manifest or query changes. Cases: `FS-003:private-manifest-authority`, `FS-003:private-manifest-cursor`.
- **FS-003.04** [Browser] Page across selected manifest entries in packaged Firefox while retaining the same local revision and exact byte counts and file digests. Cases: `FS-005:packaged-transfer`.

**FS-004 — Metadata listing.** [Unit, Integration]
- **FS-004.01** [Unit] Default root summary (`recursive=false`), <=16 dir/ext filters (`1–24` alnum/_/-), simple globs `1–128` (<=4 `*`, 0 regex), prefix <=512, cursor <=800, `1–100` lexically ordered entries (I7). Cases: `FS-004:metadata-only`.
- **FS-004.02** [Integration] Bind keyset cursor to Target, query & manifest gen with 0 file reads, VFS build or observation writes (I8). Cases: `FS-004:gateway-list`.

**FS-005 — Staged transfer.** [Unit, Integration, Browser]
- **FS-005.01** [Unit] Per Binding enforce <=2 open xfers, <=32 MiB decoded stage, physical quota & 10m TTL; sequential canonical b64 chunk (1-192 KiB decoded, idempotent retry, empty/gap/overlap reject, 0B commit sans chunks, 0 TTL extend); contiguous OPEN prefix; OPEN/VERIFYING/DISPATCHED/terminal/HOLD/ABORTED states; keep uncertainty, free quota only on proven pre-effect fail/abort, block cleanup on conflicting receipts & check preconditions pre-admit/stage (I3,I4,I7). Cases: `FS-005:quota-reservation`, `STORE-003:transfer-retention`, `FS-005:exact-retry`, `FS-005:chunk-ack-retry`, `FS-005:nonempty-chunk`, `FS-005:corrupt-prefix`, `FS-005:lost-commit`, `FS-005:start-ack`, `FS-005:pre-effect-restart`, `FS-005:terminal-transfer-receipt-fence`, `FS-005:contradictory-retention`, `STORE-003:transfer-retirement-receipt-fence`, `FS-005:abort-held`, `FS-005:start-admission-preconditions`, `FS-005:start-storage-preconditions`.
- **FS-005.02** [Integration] Support inline/start/chunk/commit/abort with per-call operationKey; start binds transfer to Target/Grant/Op (0–16 MiB, 0 native effect); commit checks length, SHA-256, lease/preconditions & durable journalled readback with idempotent replay (I1,I6). Cases: `FS-005:sdk-start-scope`, `FS-005:sdk-commit-replay`.
- **FS-005.03** [Browser] chunked transfer (<=16 MiB/file, <=64 MiB combined) & multi-page readback. Cases: `FS-005:packaged-transfer`.
- **FS-005.04** [Unit] Recheck the original transfer expiry after awaited proof and quota reads, inside privileged chunk and cursor writes, and immediately before native invocation. For scratch publication, bind the original commit mode, Grant, Target and complete stage to the same transaction as the root update. Preserve retained bytes and a definite rejection when the original expiry prevents invocation (I1,I4,I6,I7). Cases: `FS-005:original-chunk-expiry`, `FS-005:queued-chunk-expiry`, `FS-005:original-native-expiry`, `FS-005:original-scratch-expiry`.
- **FS-005.05** [Browser] Expire an original transfer while a strict scratch root transaction is queued. Verify that no root becomes visible and the transfer metadata, staged root and original chunk survive (I4,I6,I7). Cases: `FS-005:strict-scratch-expiry`.
- **FS-005.06** [Unit] Authorize each new staged chunk against the exact physical byte and record delta. Check the privileged capacity ledger without enumerating retained files. A rejected or repeated chunk leaves the acknowledged bytes unchanged (I4,I7). Cases: `FS-005:exact-stage-ledger-delta`.

**FS-006 — Revision proof and mutation.** [Integration, Browser]
- **FS-006.01** [Integration] Digest SourceRevision over native ID + sorted paths/lengths/SHA-256s; invalidate on manual edits/ID shifts/reloads/uncertain ops; run full snapshot/readback absent reliable CAS (same-size/ABA/async); rename drops src only post-dest readback (I6,I8). Cases: `FS-006:revision-and-rename`.
- **FS-006.02** [Browser] Check readiness pre-write (`currentInterfaceMode==='edit'`, __editorReady, __draftChoiceSettled, editors `!readOnly`, aiAgentActivityState idle/known, `!__aiGeneratorGuard.blocked()`, 0 handoff/collab/Save); never call __generatorAiMutationBlock, wake Helper or markClean (I2). Cases: `SYS-002:controller-editor`.

**FS-007 — Binding-scoped durability and recovery.** [Integration, Browser]
- **FS-007.01** [Integration] Key private data by `(installationId, workspaceId, assignmentGeneration, bindingGeneration, nativeDigest)`; commit pointer via PUBLISHING markers (intended=committed, prior=rejected/QUOTA_EXCEEDED, ambiguous=EFFECT_UNKNOWN); ban >1,000-file native src/ snapshots (I4,I6). Cases: `FS-007:exact-prior-pointer`, `FS-007:mixed-pointer-rejection`.
- **FS-007.02** [Browser] pre-effect checkpoints (5 unpinned + pins + unresolved inside 64 MiB), <=32-orphan-chunk GC/step (halt on corrupt meta) & isolated Binding adoption (I7). Cases: `SYS-001:firefox-lifecycle`.


## Isolated computation (COMPUTE)

**COMPUTE-001 — Guest boundary.** [Unit, Integration, Browser]
- **COMPUTE-001.01** [Unit] Run guests in fresh QuickJS runtime; kill Worker on timeout/cancel/init/OOM (`UNSUPPORTED_INTERFACE` if Worker/CSP/WASM unavailable, 0 fallback); expose 0 DOM/browser/fetch/WS/process/require/eval/creds/page-bridge/unvetted loader/nested-compute/Save/POST/preview-exec; drop queued calls past cancel/deadline & block late terminal success past deadline or unsettled broker calls (I2,I3,I4,I5). Cases: `COMPUTE-001:runtime-lifecycle`, `COMPUTE-001:startup-failure`, `COMPUTE-001:broker-reply-failure`, `COMPUTE-001:interrupt-lifecycle`, `COMPUTE-001:no-ambient`, `COMPUTE-001:restricted-guest-apis`, `COMPUTE-001:queued-cancel`, `COMPUTE-001:queued-deadline`, `COMPUTE-001:terminal-fence`.
- **COMPUTE-001.02** [Integration] Failures leave native editor & other Workspaces unaffected without perm expansion (I5). Cases: `COMPUTE-001:failure-isolation`.
- **COMPUTE-001.03** [Browser] Run inside static extension compute-worker.js verifying CSP/WASM startup, interruption & 0 ambient access. Cases: `COMPUTE-001:packaged-runtime`.
- **COMPUTE-001.04** [Unit] Expose exactly the six scoped file actions. Remove guest dynamic evaluation and ordinary, async and generator Function constructor references. Keep host compiler use and broker error identity private. Classify guest-thrown errors without using guest error codes or effect fields. Cases: `COMPUTE-001:closed-scoped-guest`.

**COMPUTE-002 — Declared authority and modules.** [Unit, Integration, Browser]
- **COMPUTE-002.01** [Unit] Enforce declared path/module uniqueness, case-insensitivity & read-only imports/; cap view files/bytes pre-alloc (before-images exempt); check pinned module SHA-256 & UTF-8 pre-start (<=256 KiB/mod, <=512 KiB total; pins count in read budget; 0 network fetch) blocking guest widening (I1,I3,I5,I7). Cases: `COMPUTE-002:declaration-matrix`, `COMPUTE-002:view-file-bound`, `COMPUTE-002:view-byte-bound`, `COMPUTE-002:combined-view-bound`, `COMPUTE-002:write-only-read-budget`, `COMPUTE-002:declared-view-minimization`, `COMPUTE-002:pinned-module`, `COMPUTE-002:module-integrity-matrix`, `COMPUTE-002:guest-authority`.
- **COMPUTE-002.02** [Integration] Require COMPUTE + READ_SOURCE (reads/modules) + WRITE_SOURCE (writes); permit source-free compute (I1). Cases: `COMPUTE-002:restricted-sdk-controller-journal`, `SCOPE-007:restricted-private-publication`.
- **COMPUTE-002.03** [Browser] declared access, pinned modules/denials, pure compute & 0 Grant escalation. Cases: `COMPUTE-002:packaged-declarations`.

**COMPUTE-003 — Bounded view and publication.** [Unit, Integration, Browser]
- **COMPUTE-003.01** [Unit] Expose only declared read/list/write/delete ops on immutable view (list meta-only; staged writes visible inside run); deny stale views; cap <=256 reads, <=64 writes, maxBytes 1-16 MiB & <=16 MiB stage via 1 view permit (100 reads = 0 per-read gateway calls); drop staging on error/timeout/cancel/limit/revoke (I2,I4,I5,I7). Cases: `COMPUTE-003:scoped-staged-visibility`, `COMPUTE-003:metadata-only`, `COMPUTE-003:stale-publication`, `COMPUTE-003:stale-module-result`, `COMPUTE-003:bounded-view`, `COMPUTE-003:discard-failure`.
- **COMPUTE-003.02** [Integration] Publish <=1 time post-return with fresh permit, staged digest & preconditions (FS-002/006/007, OP-006); preserve earlier committed parent steps blocking guest commits (I2,I4). Cases: `COMPUTE-003:publication-receipt`, `COMPUTE-003:parent-effects`.
- **COMPUTE-003.03** [Browser] staging/visibility, abort-discard & restricted publication receipts. Cases: `COMPUTE-003:packaged-publication`.
- **COMPUTE-003.04** [Unit] Repeated guest reads use bytes already retained in their declared view under the current local lease. Obtain fresh authority before exposing output or publishing staged writes. Cases: `COMPUTE-003:cached-read-authority`.
- **COMPUTE-003.05** [Browser] Measure actual Gateway storage proofs for one and 100 reads of the same selected file in packaged Firefox. The proof count stays independent of guest read count. Cases: `COMPUTE-003:packaged-cached-read-proofs`.

**COMPUTE-004 — Resource budgets.** [Unit, Integration, Browser]
- **COMPUTE-004.01** [Unit] Cap script <=131,072 UTF-16 CU, worker src/msg <=256 KiB UTF-8, heap 32 MiB (1-64 MiB cfg), stack 256 KiB, <=1,000 broker msgs, console <=64 KiB & res+console <=192 KiB; kill CPU/OOM uncatchably; reject proto pollution, bad JSON, reentrant msgs, dup mods & forged paths; drain tasks with 0 post-dispose callbacks (I3,I5,I7). Cases: `COMPUTE-004:input-memory-stack`, `COMPUTE-004:uncatchable-budget`, `COMPUTE-004:budget`, `COMPUTE-004:output-budget`, `COMPUTE-004:malformed-guest`.
- **COMPUTE-004.02** [Integration] Enforce admitted deadline (30s default, 1ms–1h) killing Worker without freezing controller. Cases: `COMPUTE-004:deadline-authority`, `COMPUTE-004:worker-resource-isolation`.
- **COMPUTE-004.03** [Browser] CPU/OOM interruption and subsequent isolation. Cases: `COMPUTE-004:packaged-budgets`.
- **COMPUTE-004.04** [Unit] Enforce both the UTF-16 code-unit and UTF-8 byte limit before scoped computation opens its broker. Cases: `COMPUTE-004:scoped-source-limits`.


## Preview (PREVIEW)

**PREVIEW-001 — Correlation and freshness.** [Unit, Browser]
- **PREVIEW-001.01** [Unit] Match callerId, evaluateJs protocol, expected WindowProxy/origin, preview Epoch, Binding & SourceRevision; fence inflight calls on nav; requireFresh defaults true (false never accepts unknown/wrong doc) (I2,I8). Cases: `PREVIEW-001:frame-correlation`.
- **PREVIEW-001.02** [Browser] isolated frame postMessage correlation & forged-reply rejection. Cases: `SYS-003:preview-message`.

**PREVIEW-002 — Refresh.** [Integration, Browser, Owner]
- **PREVIEW-002.01** [Integration] Need PREVIEW_CONTROL (+PREVIEW_EXECUTE preamble), settle src, verify applied SourceRevision via nonce, render receipt & src recheck (30s def); run preambles 1x pre-start restoring descriptors on exit (I2,I8). Cases: `PREVIEW-002:verified-refresh`.
- **PREVIEW-002.02** [Browser] hardReloadOutputIframe, nonce match & nav reset. Cases: `ID-003:revision-semantics`, `PREVIEW-004:packaged-diagnostics`.
- **PREVIEW-002.03** [Owner] native Perchance reload/startup fidelity. Cases: `SYS-004:deployment-identity`.

**PREVIEW-003 — Evaluation and result staging.** [Integration, Browser, Owner]
- **PREVIEW-003.01** [Integration] Need PREVIEW_EXECUTE, inline js or READ_SOURCE path (<=131,072 CU / `256 KiB`), `1-120000 ms` timeout (30s def), 0 implicit refresh & bounded output/freshness; optional resultPath decodes data URLs & publishes with fresh permit; mid-eval nav/timeout -> UNKNOWN (I2,I4). Cases: `PREVIEW-003:eval-and-result-path`.
- **PREVIEW-003.02** [Browser] async page_eval & forged-reply rejection. Cases: `SYS-003:preview-message`, `ID-003:revision-semantics`.
- **PREVIEW-003.03** [Owner] live preview evaluation without Helper session access. Cases: `SYS-004:deployment-identity`.

**PREVIEW-004 — Diagnostics.** [Unit, Integration, Browser]
- **PREVIEW-004.01** [Unit] Keep 1 ring/Epoch (<=1,000 entries, <=256 KiB, <=4 KiB/entry, monotonic seq, drop count); collect console/runtime/warnings/syntax truthfully (missing lint => unavailable, never 0); redact secrets/raw data pre-receipt/ring (I5,I7,I8). Cases: `PREVIEW-004:ring-bounds`, `PREVIEW-004:ring-deduplication`, `PREVIEW-004:native-drop-count`, `PREVIEW-004:diagnostic-truth`, `PREVIEW-004:syntax-provenance`, `PREVIEW-004:empty-syntax`, `PREVIEW-004:receipt-redaction`.
- **PREVIEW-004.02** [Integration] Fence cursor (previewEpoch, lastSequence) limit `1–100` reporting gaps/stale epochs (I8). Cases: `PREVIEW-004:cursor-fencing`.
- **PREVIEW-004.03** [Browser] console/runtime/warning/syntax, unavailable-interface & nav-reset diagnostics. Cases: `PREVIEW-004:packaged-diagnostics`.

**PREVIEW-005 — Viewport.** [Unit, Integration, Browser]
- **PREVIEW-005.01** [Unit] Require PREVIEW_CONTROL, logical `200-4096 x 150-4096` px or reset:true, 5s def bound, measured logical/DPR/scale output, restore on detach/45s idle, keep over refresh & report viewportRecovery when batch aborts pre-reset (I4,I8). Cases: `PREVIEW-005:reset-geometry`.
- **PREVIEW-005.02** [Integration] Serialize viewport operations inside Workspace queue (I2). Cases: `PREVIEW-005:serialized-viewport`.
- **PREVIEW-005.03** [Browser] Measure resize, refresh and reset geometry in packaged Firefox. Cases: `CAP-002:packaged-geometry`.
- **PREVIEW-005.04** [Unit] After an attested reload, bind viewport restoration to the verified preview document and the original unexpired refresh permit. Restore at most once without acquiring or spending another permit. If that window expires before restoration, retain the verified reload as a partial effect. Cases: `PREVIEW-005:restore-original-window`.


## Actual preview pixels (CAP)

**CAP-001 — Privileged acquisition.** [Unit, Integration, Browser, Owner]
- **CAP-001.01** [Unit] Accept typed bg cmd (operationId, nonce, sender tab/frame/doc, PreviewRevision, expiry, bounds) from active top-frame https://perchance.org tab (keep empty draftId); recheck sender/doc/URL/scope at capture & pre-return; capture 1 rect (0 RPC, full-tab fallback, DOM rebuild or Save); settled fail frees fence, pending timeout holds fence until settled & blocks late return (I1,I2,I3,I5). Cases: `CAP-001:sender-denial`, `CAP-001:scope-denial`, `CAP-001:empty-draft`, `CAP-001:sender-matrix`, `CAP-001:single-rectangle`, `CAP-001:post-image-fence`, `CAP-001:publication-fence`, `CAP-001:acquisition-failure-release`, `CAP-001:pending-timeout-fence`, `CAP-001:publication-deadline`.
- **CAP-001.02** [Integration] Require CAPTURE_PREVIEW + PREVIEW_CONTROL, live controller, original Grant/Target/Binding/Epoch, 1-use permit & unexpired deadline (I2). Cases: `CAP-001:original-permit`, `CAP-001:privileged-rect`.
- **CAP-001.03** [Browser] Call browser.tabs.captureTab for bound rect only enforcing sender/app authority despite `<all_urls>` perm. Cases: `CAP-001:packaged-acquisition`.
- **CAP-001.04** [Owner] unattended capture consent/disclosure. Cases: `CAP-001:owner-acquisition`.

**CAP-002 — Geometry and privacy.** [Unit, Integration, Browser, Owner]
- **CAP-002.01** [Unit] Measure visible `#outputIframeEl` rect in captureTab CSS-px, borders, transform, zoom, scroll, DPR, viewport & scale; reject hidden/offscreen/clipped/occluded/pointer-events:none/transparent overlays or bad dims (I5,I8). Cases: `CAP-002:geometry-exclusions`, `CAP-002:geometry-matrix`.
- **CAP-002.02** [Integration] Recheck child doc, preview Epoch, PreviewRevision, tab/doc & rect pre/post-capture; drop bytes on nav/edit/revoke/loss/timeout/change; never capture/persist/log full-tab pixels or fallback-crop (I2,I5). Cases: `CAP-002:privacy-geometry`, `CAP-002:acquisition-races`, `CAP-002:pattern-exclusion`.
- **CAP-002.03** [Browser] Firefox compositor pixels at `1024×768`, `390×844`, `DPR=2`, scroll/clip/overlay exclusion & cross-origin isolation. Cases: `CAP-002:packaged-geometry`, `CAP-002:packaged-hidpi`.
- **CAP-002.04** [Owner] bound-preview-only capture on Perchance UI. Cases: `CAP-002:owner-geometry`.

**CAP-003 — Image representation.** [Unit, Integration, Browser, Owner]
- **CAP-003.01** [Unit] Return bytes, MIME, w/h, length, SHA-256, ts, Target, PreviewRevision/freshness, viewport, DPR & scale; reject bad headers; default PNG & 1024px edge (maxWidth/maxHeight `1-2048`); cap decoded <=1 MiB & <=4 images/Op; allow PNG/JPEG/WebP (quality `0.1-1`, default `0.8` lossy, invalid on PNG) (I3,I7,I8). Cases: `CAP-003:png-integrity`, `CAP-003:invalid-image`, `CAP-003:metadata-integrity`, `CAP-003:image-bounds`, `CAP-003:all-formats`.
- **CAP-003.02** [Integration] Deliver MCP image blocks minus dup base64/secrets classifying failures truthfully (I8). Cases: `CAP-003:sdk-image-delivery`, `CAP-003:failure-classification`.
- **CAP-003.03** [Browser] PNG/JPEG/WebP compositor captures & decoded pixels. Cases: `CAP-003:packaged-codecs`.
- **CAP-003.04** [Owner] ChatGPT image rendering. Cases: `CAP-003:owner-rendering`.
- **CAP-003.05** [Integration] Reject PNG quality during standalone and batch admission before creating an Operation or segment. Cases: `CAP-003:png-quality-admission`.

**CAP-004 — Scoped image transfer.** [Unit, Integration]
- **CAP-004.01** [Unit] Reserve byte len/digest/MIME inside <=64 manifests & <=8 MiB/Workspace (`600000 ms` fixed TTL; fail `now>=expiresAt`); take sequential canonical b64 chunks <=196,608B (<=262,144 b64, <=6 chunks/1 MiB) + idempotent retry; check len/SHA-256/dims/MIME pre-READY; stop on post-await revoke/lease loss (I2,I3,I7). Cases: `CAP-004:quota-expiry`, `CAP-004:chunk-retry`, `CAP-004:commit-integrity`, `CAP-004:revocation`.
- **CAP-004.02** [Integration] Bind BLOB start/chunk/commit to `(workspaceId, operationId, epoch, bindingRevision, tabInstanceId, index 0-3)` while RUNNING rechecking Grant/perms; allow idempotent resume (0 re-capture); hide RUNNING captures while hydrating committed terminal images past lease expiry with same direct/status ACLs & bytes (I1,I2,I5,I6). Cases: `CAP-004:wire-chunks`, `CAP-004:policy-recheck`, `CAP-004:scope-matrix`, `CAP-004:lost-response-terminal-read`, `OP-004:sdk-image-parity`, `CAP-004:expired-result-recovery`.


## Public retrieval (FETCH)

**FETCH-001 — Network policy.** [Unit, Integration]
- **FETCH-001.01** [Unit] Enforce FETCH_PUBLIC + WRITE_SOURCE (+FETCH_POST standalone POST), URL <=2048 chars, POST body <=262,144 UTF-8B, HTTPS approved allowlist, 0 creds/userinfo/IPs/private/meta/ports/fragments/redirects (5-hop cap if on) & deadline/cancel propagation (`public-fetch.ts`, I3,I5). Cases: `FETCH-001:network-denial`.
- **FETCH-001.02** [Integration] Ban open proxy; block unlisted hosts pre-network (I5). Cases: `FETCH-001:gateway-policy`.
- **FETCH-001.03** [Unit] Governed `src/` retrieval requires `READ_SOURCE` as well as `FETCH_PUBLIC` and `WRITE_SOURCE`. POST requires `FETCH_POST`. Private `scratch/` retrieval can use the scoped writer without `READ_SOURCE`. Check those permissions before source inspection, network invocation or publication. Cases: `FETCH-001:governed-permissions`.
- **FETCH-001.04** [Integration] Reject a Connector missing `READ_SOURCE` before admitting a governed retrieval. Exercise source-free `scratch/` GET and POST through the same authenticated browser. Cases: `SCOPE-007:restricted-private-publication`.

**FETCH-002 — Exact publication and POST recovery.** [Unit, Integration, Browser]
- **FETCH-002.01** [Integration] Default scratch/; allow governed src/ with src/perm/preconds (no panels/imports/); cap stream inside remaining <=16 MiB Op budget, preflight pre-net, stage GET group 1x & save POST intent pre-dispatch (UNKNOWN/PARTIAL on uncertainty, 0 replay) (I2,I4). Cases: `FETCH-002:governed-src`.
- **FETCH-002.02** [Unit] Redact URL queries/bodies in logs, treat uncertain POST as UNKNOWN & stage verified native write cleanly (I4,I5). Cases: `FETCH-002:native-publication`, `FETCH-002:post-uncertainty`.
- **FETCH-002.03** [Browser] governed fetch/write uncertainty handling. Cases: `FS-005:packaged-transfer`, `FETCH-002:packaged-governed-retrieval`, `FETCH-002:packaged-revoked-retrieval`.
- **FETCH-002.04** [Unit] Record a verified positive POST response before reading, encoding or hashing its body. If response handling, receipt persistence or file publication fails, preserve the confirmed effect as partial and leave the destination unchanged when publication never started. Cases: `FETCH-002:accepted-post-phase`, `FETCH-002:retained-post-receipt`.
- **FETCH-002.05** [Integration] The privileged journal keeps the accepted response tied to the original public POST segment before the result is delivered. Cases: `SCOPE-007:restricted-private-publication`.

**FETCH-003 — Public generator imports.** [Unit, Integration, Browser]
- **FETCH-003.01** [Integration] Import 1-8 slugs (`[a-z0-9][a-z0-9-]{0,119}`) + optional 1-64 paths via public API (credentials:omit, 0-hop redirects, 2 reads rejecting mixed revs; caps 4 MiB meta, 1,000 files, 16 MiB/file, 32 MiB/gen) into R/O rev-pinned `imports/<slug>/` keeping prior pointer on fail (I6,I7). Cases: `FETCH-003:gateway-import`.
- **FETCH-003.02** [Browser] public import readback & R/O guard. Cases: `FS-005:packaged-transfer`, `FETCH-002:packaged-governed-retrieval`.
- **FETCH-003.03** [Unit] Verify immutable revision-pinned import snapshots & failure rejection preserving prior pointers (I6). Cases: `FETCH-003:immutable-imports`.


## Native Save (SAVE)

**SAVE-001 — Admission and native dispatch.** [Integration, Browser, Owner]
- **SAVE-001.01** [Integration] Standalone only with READ_SOURCE + SAVE + external-write opt-in, operationKey, intendedSourceRevision & verified expectedSavedRevision; check ID/owner/reserve/lease/permit/readiness & intended-vs-saved snapshots pre-dispatch; ban /api/save, markClean, implicit Save or Helper control (I1,I2). Cases: `SYS-004:source-save`, `SAVE-001:admission-context`.
- **SAVE-001.02** [Browser] app.saveGenerator guard, stale denial & 0 implicit Save. Cases: `SYS-002:controller-editor`, `SAVE-001:packaged-native-recovery`.
- **SAVE-001.03** [Owner] real app.saveGenerator dispatch & native challenge handling. Cases: `SYS-004:deployment-identity`.

**SAVE-002 — Independent persisted verification.** [Integration, Browser, Owner]
- **SAVE-002.01** [Integration] Confirm Save solely via readback of saved ID, panels & src/ manifest bytes/SHA-256 (`ALREADY_MATCHES` only post-match); keep Holds on conflict/timeout/lost ACK with R/O reconcile; route CAPTCHA/challenges to operator UI; release Save pin only on verified success (I4,I8). Cases: `SAVE-002:independent-readback`, `STORE-003:save-pin-release`.
- **SAVE-002.02** [Browser] Save hold retention & checkpoint unpin. Cases: `SYS-002:controller-editor`, `SAVE-001:packaged-native-recovery`.
- **SAVE-002.03** [Owner] persisted bytes via independent readback. Cases: `SYS-004:deployment-identity`.


## Storage, migration and retirement (STORE)

**STORE-001 — Canonical durable authority.** [Unit, Integration, Owner]
- **STORE-001.01** [Integration] Keep Registry/Workspace DOs & OAuth KV canonical; CAS phase/scope/deadline/Epoch post-await; append 1 Activity event/terminal ACK (100-entry desc keyset cursor rejecting stale/offset `STALE_REVISION`; 1,000 normal visibility + indefinite unresolved overlay; dup ACKs idempotent); use marked BLOBs + legacy fallback failing closed on corrupt marked payloads (I6,I7). Cases: `OP-003:restart-outbox`, `STORE-001:native-receipt`.
- **STORE-001.02** [Unit] Verify Activity keyset cursor bounds & unresolved overlay isolation. Cases: `STORE-001:activity-storage`.
- **STORE-001.03** [Owner] durable SQL/KV persistence across deployed updates. Cases: `SYS-004:deployment-identity`.
- **STORE-001.04** [Integration] Keep the authenticated legacy Activity recovery endpoint separate from the live native Activity feed. After native cutover, recovery reads the retained legacy record without changing either authority. Cases: `STORE-001:legacy-activity-recovery`.
- **STORE-001.05** [Unit] Read at most two bounded legacy Activity record parts per recovery page and return their exact byte digests. Preserve malformed parts and reject a cursor whose legacy record revision has changed. Cases: `STORE-001:bounded-legacy-activity-recovery`.

**STORE-002 — Migration and rollback.** [Unit, Integration, Owner]
- **STORE-002.01** [Integration] Explicit `CANONICAL_STORAGE_MODE` (`legacy|prepare|native`) drives resumable bounded prep (Registry <=32k char part / <=32 events <=512 KiB / <=32 notices <1 MiB / <=32 shadow deletes; Workspace <=16 recs / 1 MiB + 1 overshoot; <=128 24h receipts), atomic markers (Registry >=2/v2 >=3, Workspace 2+NATIVE), pre-cutover `503 GATEWAY_DEGRADED` on nonempty pre-index Workspaces & 0 auto-delete/re-pair (I6,I7). Cases: `STORE-002:pre-index-migration`, `STORE-002:migration-retry`.
- **STORE-002.02** [Owner] real migration, rollback compatibility & quota post-deploy. Cases: `SYS-004:deployment-identity`.
- **STORE-002.03** [Unit] Measure the exact serialized UTF-8 bytes of stored arguments, results and late observations. Absent payloads cost zero bytes. Build and verify versioned counters in bounded resumable batches before using them for admission and result omission. Preserve canonical payloads and receipt digests across failure. Workspace schema 3 fences older writers after verified accounting becomes authoritative in either canonical storage mode. Cases: `STORE-002:exact-byte-accounting`.
- **STORE-002.04** [Integration] Limit active operation arguments to 2 MiB and ordinary retained results to 8 MiB including late evidence. At capacity, preserve minimal receipts, unresolved evidence and outstanding delivery. Stop new payload admission while already above the retained limit. Cases: `STORE-002:argument-byte-limit`, `STORE-002:result-byte-limit`.
- **STORE-002.05** [Unit] Stamp new operation-key bindings and receipt proofs with the binary UTF-8 canonicalization version. Preserve existing digest bytes and select their original version on verification. Reject non-finite numbers and malformed strings for the new format. Cases: `STORE-002:versioned-operation-digests`.
- **STORE-002.06** [Unit] Validate retained timestamps independently of freshness. A backward clock step keeps retained acknowledgements readable and prevents expiry or mutation of affected evidence. Use non-extending monotonic elapsed deadlines within a running process. Apply a smaller observed wall-clock budget without allowing a later wall change to extend it. Recheck the original elapsed deadline after restricted staging authorization and before publication. Cases: `STORE-002:operation-clock-rollback`, `STORE-002:monotonic-elapsed-budget`, `STORE-002:restricted-publication-deadline`.
- **STORE-002.07** [Unit] Preserve existing operation-key bindings while preparing additive digest metadata. Retain the compatibility digest and never rewrite a historical digest. Cases: `STORE-002:legacy-operation-key-digests`.
- **STORE-002.08** [Unit] Serialize Workspace alarm updates and read persisted indexed deadlines after the alarm read. An earlier obligation prevents deleting or postponing its wakeup. Cases: `STORE-002:alarm-race`, `STORE-002:alarm-retry`.
- **STORE-002.09** [Integration] Re-arm cold Workspace key-only retention from persisted state even when v2 admission is disabled. Retry schedule failures without lost evidence. Cases: `STORE-002:cold-key-alarm`.
- **STORE-002.10** [Unit] Backfill Activity from a durable high-watermark while terminal appends and resolutions continue. Retain overwritten source parts, capture exact mutations in their original transaction, and verify snapshot counts, digests and effective rows before cutover. Corruption or an untracked legacy write blocks migration and retains both versions. Cases: `STORE-002:activity-high-watermark`, `STORE-002:activity-capture-restart`, `STORE-002:activity-untracked-writer`.
- **STORE-002.11** [Unit] Reserve Activity change-journal capacity for admitted completions. A bounded check can exclude a never-bound Workspace only when its canonical identity proves it could not have admitted work. A persisted drain stops new admission when headroom runs out, while original terminal delivery and authorized result access continue. Reopen admission after verified catch-up in prepare mode or after atomic native cutover. Cases: `STORE-002:activity-admission-drain`, `STORE-002:prepared-activity-pristine-workspaces`.

**STORE-003 — Local bounds, provenance and recovery.** [Unit, Integration, Browser]
- **STORE-003.01** [Unit] Cap <=4,096 keys & <=64 MiB physical/Binding across Epochs incl encoding/staging; dedup unchanged bytes solely within 1 Binding across verified Epochs with 0 cross-Binding inheritance (I5,I7). Cases: `STORE-003:historical-storage`, `STORE-003:idb-key-inventory`, `STORE-003:known-quota-rejection`, `STORE-003:deduplication`, `STORE-003:epoch-adoption`, `STORE-003:adapter-free-adoption`, `STORE-003:unchanged-adoption-stage-race`.
- **STORE-003.02** [Unit] Check manifests & staged/prior pointers on lost receipts keeping orphans & fencing races; archive/quarantine old Epoch or corrupt legacy data fencing unresolved intents; bound terminal op/xfer cleanup keeping protected evidence (I4,I6,I7). Cases: `STORE-003:lost-publication-receipt`, `STORE-003:stage-byte-revalidation`, `STORE-003:pointer-race-fence`, `STORE-003:private-publication-revision-fence`, `STORE-003:atomic-cross-epoch-gc`, `STORE-003:cross-epoch-gc-authority`, `STORE-003:offline-hold-resolution`, `STORE-003:corrupt-path-archive`, `STORE-003:archive-isolation`, `STORE-003:quarantined-reference-export`, `STORE-003:bounded-key-pagination`, `STORE-003:stale-key-pagination`, `STORE-003:transfer-retention`, `STORE-003:atomic-terminal-retention`, `STORE-003:terminal-retention-reference-fence`, `STORE-003:terminal-retention-authority`, `STORE-003:transfer-retirement-receipt-fence`, `STORE-003:strict-operation-cas`, `STORE-003:compacted-journal-proof`.
- **STORE-003.03** [Unit] List/export exact historical scope offline secret-free with race-free paging; verify digests pre-Hold ack rejecting vanished/changed evidence; keep checkpoint pins alongside Holds & 5 unpinned checkpoints (I4,I5,I6). Cases: `STORE-003:exact-offline-export`, `STORE-003:archive-reference-race`, `STORE-003:historical-hold`, `STORE-003:stage-ack`, `STORE-003:native-ack`, `STORE-003:vanished-journal`, `STORE-003:atomic-checkpoint-retention`, `STORE-003:checkpoint-retention-authority`, `STORE-003:atomic-checkpoint-pin`, `STORE-003:checkpoint-pin-authority`.
- **STORE-003.04** [Integration] Qualify physical quota & ban cross-scope dedup; retain uncertainty on missing proofs blocking new writers; stamp exports/backups with scope+SHA-256; unpin verified Save; gate historical restore & source-only import by authority+provenance; keep prior bytes read-only on migration; recover unresolved paid intents read-only sans replay (I1,I4,I5,I6,I8). Cases: `STORE-003:physical-limits`, `STORE-003:no-cross-scope-dedup`, `STORE-003:unavailable-proof`, `STORE-003:backup-provenance`, `STORE-003:save-pin-release`, `STORE-003:historical-restore`, `STORE-003:migration-restart`, `STORE-003:source-only-import`, `STORE-003:paid-intent-recovery`.
- **STORE-003.05** [Browser] Stage/quarantine selected offline files with provenance & verify Firefox storage denial, recovery export & restart persistence. Cases: `SYS-001:firefox-lifecycle`.
- **STORE-003.06** [Unit] Capture local storage authority and the expected record revision for each Binding mutation. Check the captured proof’s expiry and local generation inside the strict transaction. Abort owned queued and active transactions on invalidation. Commit the root, stage transition, references, accounting and publication receipt together. Keep a conflicting stage for reconciliation. After recording native dispatch, require a fresh proof before returning permission to invoke native work. Cases: `STORE-003:authority-transaction`, `STORE-003:atomic-root-publication`, `STORE-003:dispatch-postflight`.
- **STORE-003.07** [Browser] Verify strict IndexedDB durability, zero writes from a revoked queued transaction, and one winning publication across Firefox restart. A transaction that commits before invalidation has a committed effect. Remote revocation and local commit occur independently. Treat uncertain completion or delivery as unresolved and verify it by exact readback. Cases: `STORE-003:firefox-transaction-fence`.
- **STORE-003.08** [Unit] Track exact encoded bytes and record counts for each Binding across Epochs and for the installation. Keep the 48 MiB installation safety cap and reserve operation completion and control capacity before new effects. A full-size unresolved receipt retains its late-evidence reserve after completion. Report remaining installation capacity separately from the Binding maximum. Preserve retained bytes when storage is full. If an older writer invalidates the accounting stamp, fence scoped writes and rebuild the projection from retained bytes, including any page counted before the invalidation. Cases: `STORE-003:physical-partition-reserve`, `STORE-003:physical-projection-invalidation`, `STORE-003:physical-late-evidence-reserve`.
- **STORE-003.09** [Browser] Measure actual Firefox origin usage separately from encoded-byte accounting. Fill ordinary capacity in one Binding and verify another Binding can commit a previously reserved terminal receipt and write Stop and acknowledgement metadata. Cases: `STORE-003:firefox-physical-reserve`.
- **STORE-003.10** [Unit] Reserve the exact Workspace Stop record before returning active Binding storage authority. Preserve a recorded Stop on subsequent bind attempts. Surface installation or Binding quota exhaustion before admitting effects. Cases: `STORE-003:binding-stop-reserve`.
- **STORE-003.11** [Unit] Export a versioned operator-only reachability report for the exact Binding. Independently compare retained root and stage references with the collector's bounded proposed set. Quarantine corrupt or changing inventory and preserve the original bytes. Cases: `STORE-003:reachability-dry-run`.
- **STORE-003.12** [Browser] Download the exact Binding retention report through Firefox Setup, verify its digest and original references, and read the unchanged original and candidate chunks after restart. Cases: `STORE-003:firefox-reachability-report`.
- **STORE-003.13** [Unit] Verify both reachable chunks and orphan candidates before deleting. Compare the exact verified bytes and Binding inventory inside the deletion transaction. A corrupt or concurrently replaced reachable chunk prevents the sweep even when the candidate itself remains valid. Cases: `STORE-003:reachable-chunk-race`.

**STORE-004 — Recovery-only records.** [Integration, Browser]
- **STORE-004.01** [Integration] Exclude Resource CRUD/seed/Library, external media/upload, server plugin writes & lifecycle automation; keep BLOB/image maintenance + read-only archives (`GET /api/v1/admin/resources/export`, drafts, receipts, intents) inside ZIP32 caps (<=8 MiB comp, <=16 MiB exp/history, <=500 entries, <=1 MiB/entry, ratio <=100, rejecting traversal/dups/encryption/bad CRC or UTF-8/unknown meta) (I3,I6,I7). Cases: `STORE-004:no-lazy-seed`, `STORE-004:retired-permissions`, `STORE-004:archive-readonly`, `STORE-004:archive-isolation`, `STORE-004:archive-bounds`, `STORE-004:archive-invalid`.
- **STORE-004.02** [Browser] Surface retained archives solely in settings/recovery panels without Library tabs or startup seeds. Cases: `UI-004:packaged-layout`, `REL-001:manifest-and-diagnostics`.


## Operator console (UI)

**UI-001 — Task-first local shell and capability state.** [Unit, Browser, Owner]
- **UI-001.01** [Unit] Render task-first shell (Home, Workspaces, Connectors, Activity, Settings, contextual Recovery; 0 Library/media panes) offline-first, showing native ID (empty draftId), status, revs with age/proof, honest capability states & HTTPS / closed ShadowRoot / secret-free DOM rules (I5,I8). Cases: `UI-001:offline-shell`.
- **UI-001.02** [Browser] closed ShadowRoot, secret-free DOM, urgent approvals, credential recovery ack & draft survival. Cases: `SYS-003:console-credentials`, `SYS-001:firefox-lifecycle`.
- **UI-001.03** [Owner] operator console usability in Developer Edition & Perchance editor. Cases: `SYS-001:unsigned-install`.

**UI-002 — Consent and transitions.** [Integration, Browser, Owner]
- **UI-002.01** [Integration] Show Connector endpoints/counts/ceilings/OAuth facts (AUTH-002), Development profile vs opt-ins & immutable confirm details pre-transition/revoke/suspend; reject mismatched/stale calls cleanly (I1,I2). Cases: `UI-002:consent-and-transitions`.
- **UI-002.02** [Browser] Serialize conflicting writes, coalesce double-submits, drop late callbacks on nav/Escape/close/ID shift & retain pending state on lost ACK (I2). Cases: `SYS-003:console-credentials`, `SCOPE-006:browser-lease-lifecycle`.
- **UI-002.03** [Owner] real OAuth approval, transfer & revocation end-to-end. Cases: `AUTH-007:client-interop`.

**UI-003 — Offline and asynchronous convergence.** [Unit, Integration, Browser]
- **UI-003.01** [Unit] Partition cache by `(installationId, gatewayOrigin, pairingInstanceId, schemaVersion)` marking stale sans write authority; fence fetches by gen/AbortController, coalesce, poll active approvals (4s + backoff), honor Retry-After, split DNS/timeout/429/503/bad/quota/auth fails, Stop synchronously & cap hosts <=64 canonical entries (0 wildcards/URLs/IPs/ports/creds/locals; empty denies all) (I2,I7). Cases: `UI-003:stale-management`, `UI-003:cache-and-allowlist`.
- **UI-003.02** [Integration] Keep diagnostics, backups, recovery & quarantined imports usable offline while gating remote writes. Cases: `UI-003:offline-resilience`.
- **UI-003.03** [Browser] offline recovery export, Stop fence & allowlist persistence. Cases: `SYS-001:firefox-lifecycle`.

**UI-004 — Accessible compact layout.** [Unit, Browser, Owner]
- **UI-004.01** [Unit] Keep search/filter/sort/paging local (0 gateway calls), semantic tables & `aria-sort` (I7). Cases: `UI-004:local-tables`.
- **UI-004.02** [Browser] Enforce keyboard nav/focus-return/Escape, single scroll container, 0 horizontal overflow, 12–14px text & collapsed rows <=64px (`>=8` at `1440×900`, `>=6` at `1024×768`, `>=1` at `390×844`) across 30/50 rows in packaged UI (I7). Cases: `UI-004:packaged-layout`.
- **UI-004.03** [Owner] Developer Edition zoom, accessibility & native editing continuity. Cases: `SYS-001:unsigned-install`.


## Transport, efficiency and evidence (PERF, OBS)

**PERF-001 — Transport pacing and execution authority.** [Integration, Browser, Owner]
- **PERF-001.01** [Integration] HTTP is auth (60s heartbeat / 180s TTL / 120s poll renew); optional WS uses 1-use 30s ticket digests, <=2 sockets/lease, 0 payload/creds/route auth, catchup on open, 5s/15s jitter fallback, <=60s wake catchup & 0 periodic idle polls (I5,I7). Cases: `PERF-001:push-and-pacing`, `PERF-001:push-bundle`.
- **PERF-001.02** [Browser] controller WS coalescing, HTTP fallback & 0 idle polling across bundles. Cases: `PREVIEW-004:packaged-diagnostics`.
- **PERF-001.03** [Owner] prod hibernation, bg sleep & `<1s` p95 dispatch. Cases: `PERF-003:production-capacity`.

**PERF-002 — Measured hot paths and retention.** [Integration]
- **PERF-002.01** [Integration] Ban DB writes on read/discovery/status/guest reads meeting warm targets (idle poll <=10R/0W, active <=25R/0W, invalid lease <=2R/0W, status <=5R/0W, Activity 100 <=110R/0W, O(1) append at 0/150/999/1000 history, binary rows <=`ceil(bytes/192 KiB)`); strict size caps & misses = FAIL (I7,I8). Cases: `PERF-002:activity-index`, `PERF-002:hot-path-meters`.

**PERF-003 — Qualification workloads and cost gates.** [Integration, Owner]
- **PERF-003.01** [Integration] Benchmark deterministic loads (0/150/999/1000+ history, 1/5/10/20/30+50 Workspaces, 10/20 Connectors, 24h cleanup, faulted ACKs/xfers) metering Worker/DO/SQL/index/KV/WS/native/IDB bytes + `EXPLAIN QUERY PLAN`; measure lifecycle optimization targets <=80R/30W (stretch 40/15), full native <=120R/40W amortized, 10-write >=80% savings and mixed >=50%; report measured target misses as UNMET, not PASS, without dropping correctness obligations; require 10-read 1 admit, 100 guest reads = 0 per-read permits, 0 OAuth KV writes/op & 20-sess 30m soak (read p95 <=2s, queue reject <=1s, isol <=base+1s) (I8). Cases: `PERF-003:workload-matrix`, `PERF-003:cost-dimensions`, `PERF-003:lifecycle-budget`, `PERF-003:read-write-batching`, `PERF-003:guest-and-oauth-cost`, `PERF-003:soak-isolation`.
- **PERF-003.02** [Owner] Meter deployed Cloudflare usage separately without extrapolating local mocks. Cases: `PERF-003:production-capacity`.

**PERF-004 — Capacity and quota reserve.** [Integration, Owner]
- **PERF-004.01** [Integration] Model 8h idle, 8h/200, 24h/1000, multi-editor & large-image loads (<=20% normal / <=70% heavy; `accountUsage UNKNOWN` offline); keep estimated quota off by default & protect completion/recovery/ACK from new-work denial with UTC carry/skew/overshoot guards (I4,I7). Cases: `PERF-004:fault-isolation`.
- **PERF-004.02** [Owner] Check deployed Cloudflare quota & account usage. Cases: `PERF-003:production-capacity`.

**OBS-001 — Trace and fault evidence.** [Unit, Integration, Browser]
- **OBS-001.01** [Unit] Emit correlated redacted logs (traceId, operationId, scoped IDs, gens, Epoch, tool/seg, phase/effect, bytes/ms, revs, error codes) minus secrets/src/queries/prompts/pixels/args; split `/live` from uncached `/health` & cap KV/mem maps (I5,I7). Cases: `OBS-001:redaction`, `OBS-001:health-and-logs`.
- **OBS-001.02** [Integration] Isolate telemetry/cleanup/notification fails from committed ops keeping redacted correlation across restarts (I6). Cases: `OBS-001:isolated-telemetry`.
- **OBS-001.03** [Browser] redacted in-editor diagnostics & Options Copy/Save JSON reports (I5). Cases: `REL-001:manifest-and-diagnostics`.
- **OBS-001.04** [Unit] Project bounded redacted operation traces with structured cause codes, timestamps and exact receipt correlation. Preserve unsupported strict storage durability as a distinct error. Exclude source, credentials, user code, screenshots and raw provider payloads. Cases: `OBS-001:bounded-operation-trace`, `OBS-001:strict-durability-code`.
- **OBS-001.05** [Integration] Authorize operation trace export against the exact Workspace and operator credential. Trace committed admission, dispatch, execution start, terminal persistence, acknowledgement and authorized result projection without changing the operation outcome. Include the request identity and monotonic duration. Record exact-operation failures with a stable cause code. Cases: `OBS-001:authenticated-operation-trace`.
- **OBS-001.06** [Unit] Preserve the fixed retirement cause and original Operation correlation in session-loss events. Record the verified terminal acknowledgement digest. Cases: `OBS-001:session-loss-cause`, `OBS-001:receipt-digest`, `OBS-001:fixed-causes`.
- **OBS-001.07** [Integration] Use the same verified receipt digest for the Gateway acknowledgement and trace. A lost Activity acknowledgement keeps the canonical outcome and records a bounded failure event. Cases: `OBS-001:authenticated-operation-trace`, `OBS-001:activity-ack-loss`.
- **OBS-001.08** [Unit] Record background receipt persistence, recovery decisions, capacity refusal, invalid acknowledgements and exact durable acknowledgement separately. The Firefox Setup diagnostic export includes the last observed bounded trace with its observation time. Perchance content cannot read it through the owner channel. Cases: `OBS-001:background-completion-trace`, `OP-003:completion-alarm-retry`.


## Release and acceptance (REL)

**REL-001 — Single release and knowledge.** [Unit, Integration, Browser, Owner]
- **REL-001.01** [Integration] Build reproducible XPI, Worker ZIP, knowledge ZIP & manifest (commit/tree, protocol, SPEC/fixture/artifact SHA-256, allowlist) bundling 11 domain skills/examples, START-HERE, AGENT-INSTRUCTIONS, 19-tool TOOL-REFERENCE & workflow rules from matching hashes; drop hard-coded IDs, knowledge runtime, creds, src, CLI/daemon & Resource deps from Worker (I5,I8). Cases: `REL-001:artifact-allowlist`, `REL-001:knowledge-package`, `REL-001:package-isolation`.
- **REL-001.02** [Browser] Audit manifest perms, non-auto-install stance, Options JSON/text redaction, in-editor diagnostics & initial Inactive activation + explicit pairing gates in manager.html. Cases: `REL-001:manifest-and-diagnostics`, `SYS-003:console-credentials`.
- **REL-001.03** [Owner] Deploy pinned release artifacts solely via owner-authorized dashboard/Wrangler flow. Cases: `REL-001:authorized-deploy`.
- **REL-001.04** [Unit] Verify the exact Firefox manifest contract and CSP directives and tokens. Reject duplicate directives, unexpected script sources, expanded permissions or frame access, and unexpected archive members. Cases: `REL-001:exact-firefox-package`.

**REL-002 — Reproducible qualification.** [Unit, Integration, Browser, Owner]
- **REL-002.01** [Integration] Qualify clean exact HEAD via pinned toolchain (typecheck, requirement tests, build, verify:artifacts SHA-256 check, synthetic benchmarks, `wrangler deploy --dry-run`) with 0 live calls, merge or deploy; surface missed numerical gates as FAIL (I8). Cases: `REL-002:exact-head-qualification`.
- **REL-002.02** [Browser] XPI lifecycle, storage/restart, QuickJS Worker, compositor capture & UI layout offline in packaged Firefox Developer Edition (`>=153.0`). Cases: `SYS-003:console-credentials`, `COMPUTE-001:packaged-runtime`, `CAP-001:packaged-acquisition`.
- **REL-002.03** [Owner] Execute operator-authorized acceptance across live Perchance, ChatGPT two-chat Targets/foreign denial, image rendering, Save readback, KV token lifetime, sleep/crash, rollout/rollback compatibility & Cloudflare metering with preview builds disabled. Cases: `SYS-001:unsigned-install`, `SYS-004:deployment-identity`, `AUTH-007:client-interop`.
- **REL-002.04** [Unit] Qualify the complete unfiltered tracked test inventory. Bind independently discovered test identities and one terminal outcome per test to the exact checkout, pinned package/runtime, qualification invocation, run ID and exercised package digests. Keep Owner acceptance separate. Cases: `REL-002:run-inventory`.
- **REL-002.05** [Unit] Require a distinct full qualification status for the exact merge tree. Targeted verification requires a successful trusted base and a complete eligible diff. On explicit diagnostic runs, execute independent checks after unrelated failure and publish their evidence while retaining the overall failure. Cases: `REL-002:release-status`.
