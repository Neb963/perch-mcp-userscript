# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: incomplete; neither offline ready nor accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 atomic specification, hygiene and verification obligations. C14 and C16–C21 active; C15 requires C14; C22 requires C15 and C16–C21 (retain completed C22 work without closure); C23 then C24 require exact-head qualification. C25 owner-controlled.

## Verification

Last green transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159): `6e0362bd0a92e740594cbdd4e514331ed42eb35e`, 942 passed; typecheck, capacity, packaging and Worker dry-run passed; 175 unresolved conformance tier entries. Not strict qualification.

Latest completed run [CI 46410714064](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46410714064) on `57e7a58e3f5638fe924c9d8dbb99538363b09ec4` / tree `a22693bf59f229e2183c4ec925a7e083d00792cd`: typecheck passed, 946 passed, one failed (direct workerd HTTP disconnect; neither ingress nor Workspace observes abort); no skipped/cancelled tests. Transfer start preflight and external-tier conformance regressions passed; capacity/build skipped. CI scope selection checkpoint `0cd909befb411d691e206671e7046778971ff8ed` / tree `44176f798209f5cee1a3157e12e4e30d5ebf8408` [CI 46411703715](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46411703715) in progress. Current candidate additionally enforces combined native/local compute view bounds and separates native internal before-images from guest read allowance; COMPUTE-002 atomic review identifies missing cases explicitly.

## Active checklist

- [ ] C14/C16: complete restricted publication broker (COMPUTE+WRITE_SOURCE without READ_SOURCE); exact admitted access/permit/scope, no general storage read. Write-only transfer start/chunk/abort already implemented; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fencing.
- [ ] C15: after C14, prove recovery/build consumers; prune duplicate Resource runtime/routes/adapters, dependencies and obsolete transport paths.
- [ ] C16: scoped readiness, explicit Development consent, restricted permissions; preserve Grant ceilings.
- [ ] C17–C18: actual packaged Firefox privileged acquisition/publication, desktop/mobile/scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity and standard MCP image delivery.
- [ ] C19: packaged QuickJS Worker, declared access/modules, staged writes, resource exhaustion, interruption/revocation/restart; source-free COMPUTE.
- [ ] C20: preview freshness/state/diagnostics, syntax unavailable/error branches and native/Firefox paths.
- [ ] C21: diagnose absent HTTP disconnect abort signal; preserve failing direct-socket test, investigate runtime response/SDK cancellation semantics; bound observer cleanup independently of execution deadline. Verify wait bounds, deadline, cancellation, restart, authorization and cost.
- [ ] C05/C06/C08/C09: compact SPEC without losing obligations/limits; finish independent atomic mandatory cases and tiers, exact clean-tree evidence, repository/package hygiene and fail-closed targeted CI. Retain temporary extraction until semantic review.
- [ ] C22: remaining governed src fetch, native Save verification, receipts, completion reserve, OAuth code 60s and capacity targets; no closure before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, isolated Firefox, final tree/package audit, temporary extraction/plan removal and final evidence.

## Blockers / deferred qualification

- Local checkout unavailable (GitHub DNS); use connector Git objects and offline PR CI, no local test claim. Actual packaged Firefox remains unqualified; synthetic fixtures are not browser evidence.
- Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production or preview calls/live effects/Grant changes.
- Atomic review incomplete; no conformance or readiness claim until mandatory obligations are established at their proper tiers.

## Resume

Read exact remote HEAD/CI. Implement operation-specific restricted publication using existing VFS journal and privileged authorization, not expanded source ACL. Separate internal before-image verification from guest-readable data; bind staged publication to exact Operation, Grant, Binding/Epoch, declared paths and one-use permit. Continue independent C17–C21/C05/C08 work past the disconnect blocker.
