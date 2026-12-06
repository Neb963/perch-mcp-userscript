# Perch MCP operator guide

[SPEC.md](../SPEC.md) defines the product contract. This guide describes the required workflow; the active draft PR is not a release qualification. Verify [current evidence](../todo.md) before using important drafts.

## Install and update (operator-authorized only)

1. Verify exact candidate commit, tree, RELEASE.json and SHA256SUMS.txt. Use its matching Firefox XPI and Worker package; the version alone is insufficient. Confirm Worker source/deployment provenance and actual compatible configuration. Preserve Registry/Workspace DO identities, OAuth KV, pairing, Grants, revocations and native drafts. No automatic deployment or migration.
2. In a disposable Firefox Developer Edition profile (153.0 or newer), use `about:debugging#/runtime/this-firefox` → Load Temporary Add-on and select the XPI. Temporary installs unload on restart. Persistent unsigned installation requires compatible browser configuration. Storage, tabs and <all_urls> are requested; broad capture privilege is required for Firefox captureTab, not authority to capture arbitrary tabs.
3. Stop the previous writer; preserve unsettled effects and local recovery evidence. Open extension options from the toolbar, review activation acknowledgements and explicitly activate. No automatic import of legacy credentials or data. Never operate two writers on one native Generator.
4. Open the intended Perchance Edit page. Pair only if genuinely unpaired. Explicitly approve the independently verified exact HTTPS gateway in extension setup. Retain existing credentials and Grants. Incompatibility requires matching code/configuration, not routine re-pair or migration.

## Connect and work

Create a Workspace, create a named Connector, assign the Workspace to that Connector, and link the exact verified native editor. Connect/resume if required. Confirm the observed Binding, Epoch, permission ceiling and readiness. Copy the exact Connector MCP URL and configure the external client with OAuth. Approve the exact client, audience/redirect, Connector, permission ceiling, expiry and request facts. Development requires READ_SOURCE, WRITE_SOURCE, PREVIEW_CONTROL, COMPUTE and CAPTURE_PREVIEW; preview execution, public fetch, POST and Save are separate opt-ins. No silent Grant enlargement.

Import the matching knowledge package; see its START-HERE.md. Confirm the client lists all 19 tools, explicitly select the Target from workspace_status, read selected files and test on a disposable draft. Successful OAuth exchange or HTTP 200 alone does not prove tool discovery, verified editor lease or capability readiness. Never use a stale Target against a replacement Binding.

Automatic authenticated retirement of obsolete v1 management configuration needs no further confirmation. It revokes obsolete access, not native source or current credentials. Sealed evidence may remain; it does not prove physical purge. Retirement failure must not prevent current v2 creation; inspect bounded diagnostics and retry the same intent safely.

## Diagnose and recover

Check Settings and Activity; in extension options use Copy debug report or Save JSON (offline works). Record exact XPI/Worker provenance, Firefox version, failed action, error code and redacted diagnostics; do not share raw source, screenshots, access tokens, bootstrap/recovery secrets or callback URLs. Do not replay an issued authorization callback. On lost callback start fresh explicit OAuth authorization.

If client discovery differs from the current 19-tool schema, stop new effects and reconcile original Operations. Refresh/reconnect the same Connector URL; explicitly consent to a new Grant only when required. Do not downgrade, switch endpoints or rotate credentials to diagnose catalog differences.

For UNKNOWN/PARTIAL or lost responses, inspect operation_status using the original Target/key where authorized; operator recovery retains original-scope evidence even when agent access is revoked. Reconcile actual source, preview, saved bytes or external effects. A new key creates a new intent. Never replay uncertainty or claim cancellation reversed an effect. Recover exact historical scope through operator-only Recovery; preserve Holds/reservations.

In `operation_status`, `lateEvidence.observations` lists receipts recorded after the canonical terminal outcome. Compare their phase, effect state and digest during reconciliation. To inspect one retained body, use the administrator's Workspace recovery route `/api/v1/admin/workspaces/<workspaceId>/recovery` with `operationId` and `receiptDigest`. Keep the exported body with private recovery material. `EVIDENCE_CAPACITY` leaves the rejected body with its sender and records its digest if the original Operation has a reserved slot. Resolve the original evidence before starting another effect.

For an unacknowledged Firefox receipt, select the original Workspace, Binding and Epoch in Firefox Setup, then choose **Export selected historical scope**. The private archive includes the original local journal and any retained outbox body for that exact scope. Match the Operation ID and the retained entry digest when comparing it with Gateway recovery evidence.

In Firefox Setup, list retained scopes, select the exact historical scope, and choose **Download Binding retention report**. The report covers the selected Binding across its retained Epochs. It records manifest fingerprints, chunk references and the bounded set of proposed orphan removals. A quarantined report records the error and proposes no removals. The report contains storage identifiers and digests, so keep it with the private recovery evidence.

For global attachments from older packages, open the Firefox extension's Setup page and expand **Legacy attachment quarantine**. List retained attachments, select an inventory and download its JSON archive. Unattributed records have their own selection. Each archive identifies the original record keys, retained values and their SHA-256 digests. The SHA-256 shown after download covers the entire archive. Keep these private files with the retained evidence. Their legacy expiry and key names alone cannot establish ownership or make deletion safe.

A source validation failure can reflect a malformed native file listing or source text. Preserve the native draft and any raw file listing available through the editor before resolving the conflict. Perch stops publication when paths collide or text contains an unpaired UTF-16 surrogate. The original source stays available through its native interface.

Public retrieval into `src/` requires `READ_SOURCE`, `WRITE_SOURCE` and `FETCH_PUBLIC`. POST also requires `FETCH_POST`. The private `scratch/` writer can publish with the fetch and write permissions. Grant additional permissions only through explicit operator consent.

A positive POST response is retained even if its body or destination file cannot be verified. A partial receipt can include the accepted HTTP status. Inspect the original Operation before submitting another POST.

If the native file listing fails validation, open the exact owned editor and choose Settings → Export invalid native manifest. Keep the downloaded evidence private. It preserves the observed listing and its ordering, including invalid path text. Resolve the file conflict explicitly in the native editor before resuming writes.

If pairing was truly lost and Worker reports BOOTSTRAP_CONSUMED, credential recovery revokes prior Grants/leases, increments credential epoch, pauses/unbinds Workspaces, and requires approved local pairing and client consent. Only the operator may authorize rotation of a fresh one-use RECOVERY_SECRET (43–256 characters, at least 32 random bytes before encoding). Enter only in the native prompt. Cancel changes nothing. Lost response requires readback; do not blindly retry. Resume and link each intended Workspace after verified recovery.

An installation recovered with an older Worker can show historical Grants whose authorization already ended. Use the current administrator credential to read `GET /api/v1/admin/grants/recovery-metadata`. If `complete` is false, send `POST` to the same route with `expectedCredentialEpoch` set to the returned `credentialEpoch` and `expectedScanned` set to `scanned`. Each request checks up to 64 retained records. Repeat with the returned values until `complete` is true. After an interrupted request, read progress before resuming. The repair revokes metadata only for provably superseded Grants. It preserves current credentials, original consent and SDK records for inspection. Keep Grants with an unverified epoch in the history and resolve them using retained evidence.

## Migration and rollback

Normal v2 setup does not require storage migration. Preserve namespace/version markers and backup evidence. Before deliberate migration inspect per-domain legacy/prepare/native state, quiesce pre-index work where required, export and verify original bytes, and resolve blockers without deleting Holds. Preparation does not establish native authority; only verified cutover does. Never revert to stale readers after native markers; use compatible binary or forward repair. Never restore revoked Grants, reset storage or reuse old credentials to pass tests. Pause and verify writer stopped before changing XPI.

Activity preparation keeps a fixed copy-on-change view of the original source while the Registry continues receiving terminal notices and resolutions. Storage status reports `pendingChanges` and `draining` during the migration. When headroom reaches the amount reserved for outstanding completions, new admissions pause. Terminal delivery and authorized result lookup continue. Prepare mode can reopen admissions after the pending changes are verified. Native mode reopens admissions after the atomic cutover. The retained legacy Activity and captured source parts remain available for evidence. A blocked migration needs the source or writer issue resolved before an explicit restart.

Use the administrator credential with `GET /api/v1/admin/activity/legacy-recovery` to inspect the retained legacy record in bounded pages. The response includes the original part numbers, text and SHA-256 digests. Pass the returned `cursor` back unchanged until it is null. A stale cursor requires restarting the read. Once `frozen` is true, the live native Activity feed can advance independently of the retained record.

If Firefox Setup reports that a retained identity requires migration, the existing installation and pairing records remain stored. Use the authenticated offline recovery controls to inspect and export the retained evidence. Preserve the installation identity and credentials during review.

The persisted installation contract selects OAuth registration policy. Each Grant keeps its original consent lifetime and audience across Worker restarts, execution rollout switches and execution pause. Legacy consent stays finite. V2 consent stays active until revoked and issues finite access tokens. If the gateway reports `INCOMPATIBLE_VERSION`, restore a Worker that supports the persisted contract and keep the existing Registry and OAuth KV namespaces.

A reserved authorization code or an unsealed exchange cannot authorize execution or refresh. An exchange that may have persisted waits for verified evidence from the original SDK Grant and token generation. Existing consent issued before the lifecycle hooks can use its original credentials and records a seal on its next valid refresh.

Registry alarms rebuild the OAuth lifecycle schedule from retained Grant records in batches of at most 64. The schedule tracks code reservations, finite consent, revoked retention and SDK repair separately. The current credential epoch gates active Grant maintenance. Previously revoked Grants with pending SDK cleanup and Grants retained after recovery stay available for reconciliation. The schedule is derived and can coexist with compatible earlier Workers that update the canonical Grant records.

Workspace alarms drain terminal notifications and honor the earliest indexed operation, media or operation-key retention deadline. An additive SQLite generation advances in the same transaction when work can become due sooner. If an earlier obligation arrives during alarm reconciliation, the Worker rechecks the persisted deadlines. After repeated changes it schedules a near-term follow-up. Existing operation keys and receipts preserve their original retention.

New OAuth approval requests share a 60-second allocation window with limits of 12 per registered client, 60 per recognized origin class and 120 per installation. The existing limit of 100 unexpired approvals also applies. A `429` response includes `Retry-After` for new requests. An exact pending request can reuse its original form and deadline. To finish an existing approval, submit its original form on the gateway origin. Completion operates independently of allocation capacity.

## Acceptance checklist (explicitly authorized operator work)

- Verify exact release hashes and compatible deployed Worker/flags, stable extension ID and activation. Demonstrate real Firefox isolation, restart, storage/recovery, writer exclusion, revocation and stale scope rejection.
- Confirm actual external client discovery of exactly 19 tools, two independent Connector/Workspace scopes, denial of foreign access, persistent OAuth consent and real access-token refresh behavior.
- On a disposable generator verify native selected reads, guarded writes, isolated compute, fresh preview diagnostics/viewport reset, actual visible preview-only pixels (no editor leakage), image rendering in the client, and explicit Save with independently verified persisted readback. Preserve unknown outcomes and stop on failure.
- Verify real provider operation/cost limits, Cloudflare account counters, migration/rollback if applicable, and exact scoped evidence. Report failures; offline mocks do not satisfy owner gates. No automatic merge, production deployment, preview probe or credential action by the implementation agent.
