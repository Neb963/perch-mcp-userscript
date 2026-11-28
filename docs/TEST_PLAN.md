> **2026-11-28 test target:** [EXT-001..020 single-XPI owner requirements](v0.3/FIREFOX-EXTENSION-AUTHORITY.md) plus retained v0.3 gates. The owner-run standalone screenshot demonstrated Firefox preview-only pixels but did not qualify the integrated MCP screenshot or its revision/authorization/transport. Require XPI manifest/permission checks, content/background isolation, storage and browser restart, correct occlusion/scale/clip/privacy rejection, exact image result and safe cutover. Old Violentmonkey cases below are compatibility tests, not sufficient evidence for the new product.

# Verification and release gates

## v0.3 acceptance

Use [the normative A01–A34 and OWNER-01–04 matrix](v0.3/PERCH-MCP-V0.3-IMPLEMENTATION-SPEC.md#12-acceptance-matrix-minimum-tests-all-offline-unless-marked-owner). Legacy acceptance IDs below refer to the earlier product contract. Preserve applicable regression coverage. Replace retired parity expectations with v2 denial, archive, unresolved-effect preservation and version-skew coverage.

| Evidence tier | Proof and limits |
|---|---|
| T0 | Contract, static source or schema review. |
| T1 | Deterministic unit/fault fixtures with exact positive, inverse, boundary and recovery assertions. |
| T2 | Local workerd and synthetic bundled browser with a synthetic provider, strict network denial and actual SDK ingress where applicable. |
| T5 | Measured concurrency, restart, virtual time and storage/quota faults. State the environment and workload. |
| OWNER-01–04 | Real Firefox WebExtension provider behavior, integrated preview pixels and MCP image results, real OAuth clients, and physical Cloudflare migration/push/quotas. Record `DEFERRED_OWNER` during this task. |

Use locked dependencies. Disable Cloudflare metadata and metrics, deny fixture egress and verify exact head typecheck, full tests, clean build, artifact hashes and local Wrangler dry-run. Never dispatch production readiness. Record command, versions, SHA, result counts, limitations and fixture conditions. Treat the standard image content and verified stored-source readback as separate acceptance checks. A missing screenshot capability is an explicit unresolved gate. Preserve a committed effect when delivery fails or result bytes expire.

## Historical v0.1–v0.2.0 acceptance and qualification

Evidence tiers: T0 static contract/schema review; T1 deterministic unit/fixture tests; T2 local Worker emulator and browser synthetic integration; T3 real Firefox with disposable generator and explicitly authorized provider operations; T4 deployed Cloudflare + real external web connectors; T5 concurrency and recovery run. No tier substitutes for higher-tier provider evidence. Record command, versions, fixture, expected/actual, sanitized logs, commit, date. No private captures. No GitHub Actions for design-only docs; implementation uses local tests first, focused CI as needed.

| Test | Requirements | Required evidence |
|---|---|---|
| A01 | C01–C03 clean deploy/install, no daemon, bootstrap replay/invalid/rotation | T3/T4 |
| A02 | C04–C06 2 Agents same provider, swapped path, cross-token, duplicate registration, refresh/revoke, rebind, stale grant, redirect/PKCE/CSRF, resource mismatch, public bearer denial | T2/T4 |
| A03 | C07 exact PJS/HTML/source bytes, manual edit race, duplicated tab, default/nondefault draft, native Helper busy, undo, binary, zero-byte, path traversal, case collision, partial patch | T1/T3 |
| A04 | C08 unsaved preview, changing sandbox origin, forged message, wrong frame/epoch, preamble ordering, warning/console/lint settle, pixel capture, viewport/reset, frozen page | T2/T3 |
| A05 | C09 execute_js infinite loop/memory, denied network/GM/DOM, workspace escape, cancellation, fetch private/redirect/DNS rebinding/oversize, regex ReDoS | T1/T2/T3 |
| A06 | C10 native saved/stale/clean/challenge/timeout/lost receipt/created-on-update, exact independent source readback, late provider commit, no replay | T2/T3 |
| A07 | C11 disposable create inert then Unlisted, same ID rename, duplicate new ID, owner mismatch, delete approval, uncertain lifecycle effect | T3 |
| A08 | C12 per-tool positive and negative case for every TOOLS.md row; image/music authorized output, server-state backup/restore/seed on disposable fixture, attachment across clients | T3/T4 |
| A09 | C13–C15 seed all 11 checked-in skills; import generated flat ZIP fixture, exclude report, custom fork conflicts, revision rollback, corrupt ZIP/zip bomb/traversal, dependency cycles, resource ACL and tool-only clients | T1/T2/T4 |
| A10 | C16 1/5/10/20 simultaneous independent synthetic workspaces, 5–10 Firefox tabs; same Generator ID writer contention, overload/queue, slow peer, fairness, free-tier measurement | T2/T5 |
| A11 | C17/C20 close tab, sleep, reload, expired lease, late reply, duplicate frame, worker hibernation/restart, revoke while executing, kill switch, redacted logs | T2/T3/T4 |
| A12 | C18/C19 resource export/import and local checkpoint backup, no credentials, schema migration interrupted, compatible rollback, mismatched versions, dirty draft preserved | T1/T2/T3/T4 |
| A13 | C02/C04/C17 UI setup walkthrough and keyboard-only, 1024x768/1920x1080, no double scroll, no blocked native editor on outage, exact copy values | T3/T4 |

### Release rules
All C01–C21 and 22 helper capability outcomes must have passing required tiers; additional observed browser tool outcomes tracked separately. A disabled or unavailable mandatory feature is a blocker, not a pass. Explicitly approved scope changes require client specification revision. Do not call a core preview/source milestone full parity. No live paid API or production state tests without disposable environment and operator authorization. Fixture cleanup verified; unresolved effects remain recorded and isolated. CI static/unit checks can run without secrets; deployment and OAuth interoperability manual or controlled integration environment.

### Capacity targets (provisional)
At 10 connected idle Workspaces, no cross-routing; interactive local read p95 <=2s under normal network, excluding provider/network delays; queue full explicit within 1s of admission; one slow workspace cannot delay unrelated operations beyond baseline + 1s under synthetic load. 20 synthetic concurrent sessions soak 30 min, record p50/p95/p99, disconnects, CPU, request counts, storage, memory, browser process footprint. No absolute promise until measured. Failure injection at every state transition; no silent data loss or unknown->success without reconciliation.

A14 (C21): fresh gateway initialization exposes each manifest skill and original workflow without a user ZIP; repeated initialization preserves revisions; upgrades do not overwrite customized content; export round-trip produces equivalent resource content; new agent can retrieve relevant skill through tools alone. T1/T2/T4. Verify Violentmonkey current supported version with both top and preview execution contexts and no CSP changes.

## O01–O07 offline qualification

All fixtures explicitly disable Miniflare Request.cf metadata and deny external Worker requests. CLOUDFLARE_CF_FETCH_ENABLED=false and WRANGLER_SEND_METRICS=false apply to test/build checks; all production/browser/provider tests are DEFERRED_LIVE regardless of quota reset. The runner bounds test-file concurrency at4 to contain emulator CPU/memory contention; acceptance thresholds are unchanged.

Additional suites cover consumed actual SQL cursors and complete local OAuth/MCP ingress;0/150/999/1000history and10k oversized legacy convergence; interrupted/backfilled/dirty/corrupt/mixed/native migration; exact receipt expiry and async lease/dispatch fences; hibernation API/socket attachments and bundled userscript;6/43 BLOB rows, legacy format/TTL/ACK/paid-intent faults;50-editor isolation stress; actual24h virtual-time heartbeat/poll/cleanup/restart; UTC/failed accounting/retained cleanup; SDK refresh KV coefficients; core/readiness validation and bounded diagnostics. Reproducers are scripts/benchmark-gateway.ts, benchmark-batch.ts, benchmark-media.ts, benchmark-oauth-refresh.ts, virtual-day-gateway.ts and capacity-model.ts.

Final CI runs only the existing offline verify workflow on the unmerged candidate SHA. Never dispatch verify-deployed-gateway.yml. Local wall/cursor/call counts do not establish provider CPU, billing or physical hibernation. Exact final artifacts/source/CI are recorded in RELEASE.json and verification/gateway-optimization-report.md.

Final0.2.0localqualification:553/553tests,0failed/skipped;strictTypeScript,cleanbuild,318artifacthashesandlocalWrangler--dry-runpassed. Native original/fullingresslifecycle targets remainUNMET; exact measurements, defaultlegacyoverhead,24hcleanup,SDKOAuthKVcosts,capacityassumptions andmigrationavailabilitylimitation are recorded in [gateway-optimization-report.md](verification/gateway-optimization-report.md). Exact finalsource/CI/downloadhashes are supplied by RELEASE.json and the delivered qualificationreceipt. No productionacceptance claimed.
