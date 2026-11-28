> **Verified new feasibility evidence (2026-11-28):** The owner-run **single Firefox extension** probe used `browser.tabs.captureTab({rect})` to return the actual Perchance generator preview only. Captured PNG 917×529, 15,424 bytes, SHA-256 `f0e3d00337eb65b314f7086128f873bea4c5765683acd5d88037da61ffff62e8`. [Effective requirements](v0.3/FIREFOX-EXTENSION-AUTHORITY.md); [capture decision](v0.3/CAPTURE.md). This does not demonstrate Perch MCP integrated screenshot functionality or SourceRevision/ACL; historical v0.2 statistics and userscript-only blockers below are retained as dated evidence, not active release conclusions.

# Evidence register and decision record

## v0.3 authority and baseline

The accepted scope supersedes full Helper parity and model-facing Resource retrieval. The normative acceptance IDs are A01–A34 and OWNER-01–04 in [the v0.3 implementation specification](v0.3/PERCH-MCP-V0.3-IMPLEMENTATION-SPEC.md). The [design proposal](v0.3/PERCH-MCP-V0.3-DESIGN-PROPOSAL.md) documents the public references and 25 risk hypotheses. Each phase records tests and limitations against the current contract in [the ledger](../todo.md). The [disposition inventory](v0.3/TOOL-DISPOSITION.md) ties the scope amendment to the actual baseline schemas and source.

GitHub main was verified at `9524583b04e480875011f3675a581357afe315c3`. The merge and PR #23 head `3fd1e48630737a1defd96484a3af3d3d881c84a1` both resolve to tree `1179db13df0112c15f7e7942dca198e7d0486dbe`. GitHub's [offline qualification](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46029453050) completed successfully at that exact head. The local locked v0.2.0 dependency install, strict typecheck and 553/553 tests passed under Node 24.22.3/npm 11.19.1. Earlier deployment and browser observations below stay historical.

| Baseline measurement | v0.2.0 qualification |
|---|---:|
| Native full ingress, 0/150/999/1,000 retained history | 177/52, 180/51, 180/51, 182/52 SQL reads/writes |
| Legacy full ingress, same histories | 232/80, 239/78, 253/78, 255/87 SQL reads/writes |
| Exact Workspace status | 2/0 SQL reads/writes |
| Separate ten file writes / one coherent `put_files` | 1,880/540 vs 188/54 SQL reads/writes |
| Successful OAuth refresh | 2 KV writes per refresh at 900 s access TTL |

These numbers are comparisons for V09. They come from the [baseline report and machine evidence](verification/gateway-optimization-report.md), which separate request counts, SQL, virtual-day cleanup and provider billing. A source-equivalent v0.2.0 run supplies a baseline, while each v0.3 claim requires evidence from the new tested tree.

The existing offline workflow checks out the exact pull-request head and performs locked install, tests, build, hash verification and local Wrangler dry-run. The separate production readiness workflow triggers on pushes to main or manual dispatch and contacts production. Work is confined to the nondeploying branch and production readiness is excluded.

## Historical platform evidence and v0.2.0 qualification

Review date 2026-11-26. Inputs supplied in conversation, retained externally (public repository). Archive integrity checks passed for all three. discovery-v3.zip: 89 entries (includes directories); canonical report claims 94 capabilities, 78 tested. Userscript-Perchance-MCP-Discovery.zip: 93 entries, 23 tool schema descriptions. skills-all.zip: 15 files, 13 skill bodies plus README and manifest. perchance-discovery.md: consolidated newer platform reference, 340 lines. Do not copy raw captures or third-party source into public repository without verified rights and redaction. These are historical external research, not live results of Perch MCP.

## Platform evidence extraction
| Contract | Evidence location | Adopted conclusion |
|---|---|---|
| E01 | discovery-v3 DISCOVERY.md §§1–3; perchance-discovery.md §§1–2,5 | Top-level editor has app/editor/CodeMirror/srcState; preview separate origin; full load for #edit; readiness/draft checks required. |
| E02 | FINAL_DELTA.md §1A; raw3/srcsave.json; perchance-discovery.md §§5–6 | srcState.writeFile stages bytes, native Save uploads, top-level srcManifest committed, readback exact bytes. |
| E03 | IMPLEMENTATION_READINESS.md §§1–3; state-machine.md; consolidated §§5–6 | native setters/undo, async lint, draft picker, file viewer debounce, staleness and unknown write reconciliation. Prefer native Save over direct API despite older strategy A recommendation. |
| E04 | consolidated §§3–4,6 | stable Generator ID vs slug/Public ID, owner checks, create/fork, listing, rename, duplicate, delete. Unlisted not private; initial fork may be Listed. |
| E05 | state-machine.md §§4–6; consolidated §10 | preview iframe #outputIframeEl, native reload/evaluate, warnings/runtime errors, varying sandbox host; no verified Firefox cross-frame agent bridge. |
| E06 | original discovery tools/schemas, v3 state-machine browser tool calls | 23 transcribed tools + observed internal calls; functional contract not exact native implementation. |
| E07 | original skill archive README and server-plugin/music-generation | 13 exported skills, report excluded, OpenCode unnecessary; two supplemental YAML files absent, platform examples trimmed; production state and music backend not established. |
| E08 | consolidated §§9,11 | upload verification via native flow, zero-byte anomaly, shared asset storage, revision downloads, background throttle/unknown outcomes. |
| E09 | FINAL_DELTA.md attachment section | native attachment download from OPFS; new implementation must not depend on native chat session store. |

Exclude research on PCMS account routing, native AI sessions/queue/history transport, Recent ranking, refresh markers, folder management, account changes. No reuse of native Helper protocol or its credentials. Older MCP_TOOL_SPEC.md is a different project proposal, not our tool authority. Research contains contradictory older/newer claims (public directory query params, save confirmation); consolidated reference takes precedence where directly relevant, actual live feature detection ultimately decides. All provider interfaces unofficial/subject to drift.

## External verification sources
- Cloudflare Deploy buttons: https://developers.cloudflare.com/workers/platform/deploy-buttons/ — supports declared bindings, secret prompts; actual clean deploy not tested.
- Cloudflare DO limits and hibernation: https://developers.cloudflare.com/durable-objects/platform/limits/ ; https://developers.cloudflare.com/durable-objects/best-practices/websockets/ — SQLite DO Free supported, hibernation reduces idle duration.
- Workers pricing/limits: https://developers.cloudflare.com/workers/platform/pricing/ ; https://developers.cloudflare.com/workers/platform/limits/ — current Free Workers 100k requests/day, 10ms CPU/invocation; measure DO quotas separately.
- OAuth library: https://github.com/cloudflare/workers-oauth-provider ; https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md — supports resource audiences, PKCE, DCR/CIMD profiles; library version and exact route behavior require prototype.
- MCP current protocol: https://blog.modelcontextprotocol.io/posts/2026-07-28/ ; https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28 — stateless current protocol, required headers; legacy handshake compatibility needed. Do not bind Workspace to MCP transport session.
- Firefox userscript: https://violentmonkey.github.io/api/gm/ ; https://violentmonkey.github.io/api/metadata-block/ ; https://violentmonkey.github.io/posts/inject-into-context/ ; https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src — privileged GM requests and page CSP distinction; WSS path not proven.
- Worker version rollback: https://developers.cloudflare.com/workers/versions-and-deployments/ — data storage not included.

## Feasibility gates (unresolved)
| Gate | Needed proof | Failure decision |
|---|---|---|
| F01 | Firefox manager top editor page access, native setters, unsaved preview, src CRUD, draft identity, reload/reconnect | Adjust adapter/manager; no privileged eval fallback |
| F02 | WSS from sandbox or GM long poll with no global CSP changes; tab duplication, background suspend | Select safe transport; measure quota |
| F03 | Clean dashboard deploy and exact per-Agent OAuth resource with all target web clients | Adjust standards adapter, document UI constraints; no URL tokens |
| F04 | Real native Save receipt and complete readback incl. empty/binary file and conflict | Hold writes until verified |
| F05 | Preview preamble, capture pixels, viewport and frozen eval behavior | Authorized alternative or parity blocker |
| F06 | Isolated compute with bounded FS, no ambient networking; large local storage | Vetted engine/explicit storage cap; no privileged eval |
| F07 | Authorized image/music backends and production-state backup/restore/emulator | Provider-supported alternatives; no private session extraction; block full parity if absent |
| F08 | Web client attachments, binary result, long operation handle, resource retrieval | Standard text/image/artifact fallback; disclose limits |
| F09 | 5–10 concurrent real tabs, free-tier CPU/quotas and operational budget | Tune transport/limits; paid option explicit, no auto-upgrade |

Operator explicitly selected Violentmonkey first. Decisions without direct owner instruction: Registry+Workspace DO split, OAuth library/KV, per-Agent resource URL, 1 writer per Generator ID, permission presets, local storage budgets, declarative workflow, no public redistribution, phase-first rollout. Reversible except externally published source, production restore and credential leaks. All limits provisional until measured. No live Perchance/Firefox/Cloudflare tests performed in this design task.

Self-contained handoff amendment: original attachments are historical provenance only. See PERCHANCE_ADAPTER.md and TOOL_PARITY_DETAILS.md for extracted implementation facts, and packages/resources for independently written default skills. Do not infer verification from their presence.

## O01–O07 decisions and evidence — 2026-11-27

Authority: optimization/PERCH-MCP-OPTIMIZATION-PLAN.md and companion coding prompt, baseline fb998f890e7870afac011f0c54f5035018cfe208. No production gateway/Perchance/provider/deployment call is part of qualification. Initial Miniflare default Request.cf metadata attempts were blocked by automatic approval review; passing replacements explicitly set cf:false and deny Worker egress. Public primary documentation research is separate from live runtime testing.

Decisions: keep Registry permits and receipts separate because cancelled/expired admissions need receipts without dispatch and their lifetimes differ; use staged per-domain native authority with compatible-binary fences; retain durable dispatchAttempt/RUNNING/receipt/dedup and report unmet lifecycle targets; use advisory opt-in sockets with HTTP authority; keep192KiB wire chunks and BLOBs; reuse put_files rather than add RPC; enforce conservative local allocation estimates while reporting account usage UNKNOWN. No new external service, paid binding, credential rotation or reset.

Rechecked primary sources on2026-11-27: https://developers.cloudflare.com/durable-objects/platform/pricing/ ; https://developers.cloudflare.com/durable-objects/platform/limits/ ; https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ ; https://developers.cloudflare.com/durable-objects/best-practices/websockets/ ; https://developers.cloudflare.com/workers/platform/pricing/ ; https://developers.cloudflare.com/kv/platform/limits/ . Free daily dimensions remain separate: Worker100k requests; DO100k requests/5M SQL reads/100k SQL writes/13kGB-s; KV100k reads/1k writes; DO storage5GB. Reset00:00UTC. SQL cursor counts, API invocations, duration proxies and provider billing are distinct. See the final quantitative report and operator-only acceptance checklist.

Final0.2.0localqualification:553/553tests,0failed/skipped;strictTypeScript,cleanbuild,318artifacthashesandlocalWrangler--dry-runpassed. Native original/fullingresslifecycle targets remainUNMET; exact measurements, defaultlegacyoverhead,24hcleanup,SDKOAuthKVcosts,capacityassumptions andmigrationavailabilitylimitation are recorded in [gateway-optimization-report.md](verification/gateway-optimization-report.md). Exact finalsource/CI/downloadhashes are supplied by RELEASE.json and the delivered qualificationreceipt. No productionacceptance claimed.
