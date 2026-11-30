# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: incomplete; neither offline ready nor accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 atomic specification, hygiene and verification obligations. C14 and C16–C21 active; C15 requires C14; C22 requires C15 and C16–C21 (retain completed C22 work without closure); C23 then C24 require exact-head qualification. C25 owner-controlled.

## Verification

Last green full transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159): 942 passed; typecheck, capacity, packaging and Worker dry-run passed. Not strict qualification.

Latest completed [CI 46442327187](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46442327187), `c41552f86d44a6fbc71b4bd727beb54ebd65ad9c` / tree `728fd5ebf6254c812792de0fe07720fa7d413c27`: typecheck passed; 972 passed, one existing HTTP disconnect observer failure, zero skipped/cancelled; 174 unresolved conformance tiers. C14 stale-installation regression and C20 native collector/ring bounds regressions passed. Capacity/package not run. New STORE-003 atomic storage/recovery mapping adds explicit missing integration/browser cases; CI 46443414153 pending. Restricted journal proof now revalidates installation after fresh Operation proof; regression pending.

## Active checklist

- [ ] C14/C16: complete restricted publication broker (COMPUTE+WRITE_SOURCE without READ_SOURCE); exact admitted access/permit/scope, no general storage read. Write-only transfer start/chunk/abort already implemented; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fencing.
- [ ] C15: after C14, prove recovery/build consumers; prune duplicate Resource runtime/routes/adapters, dependencies and obsolete transport paths.
- [ ] C16: scoped readiness, explicit Development consent, restricted permissions; preserve Grant ceilings.
- [ ] C17–C18: actual packaged Firefox privileged acquisition/publication, desktop/mobile/scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity and standard MCP image delivery.
- [ ] C19: verify denial compatibility, scoped staged visibility/discard cases and module integrity; add runtime lifecycle and remaining declaration cases; packaged QuickJS Worker, staged writes, interruption/revocation/restart, source-free and restricted publication.
- [ ] C20: independent ring redaction and structured regression passed; verify remaining bounds; C20 checkpoint counts native and defensive truncation and saturates dropped count; adds ring bounds/gaps and actual fixed collector unit tests. Unit regressions passed in CI 46442327187; finish scoped integration cursor, freshness/state and native/Firefox paths.
- [ ] C21: diagnose absent HTTP disconnect abort signal; preserve failing direct-socket test, investigate runtime response/SDK cancellation semantics; verify expired observer reclamation independently of execution deadline; immediate disconnect remains unqualified. Verify wait bounds, deadline, cancellation, restart, authorization and cost.
- [ ] C05/C06/C08/C09: compact SPEC without losing obligations/limits; finish independent atomic mandatory cases and tiers, exact clean-tree evidence, repository/package hygiene and fail-closed targeted CI. Retain temporary extraction until semantic review.
- [ ] C22: remaining governed src fetch, native Save verification, receipts, completion reserve, OAuth code 60s and capacity targets; no closure before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, isolated Firefox, final tree/package audit, temporary extraction/plan removal and final evidence.

## Blockers / deferred qualification

- Local checkout unavailable (GitHub DNS); use connector Git objects and offline PR CI, no local test claim. Actual packaged Firefox remains unqualified; synthetic fixtures are not browser evidence.
- Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production or preview calls/live effects/Grant changes.
- Atomic review incomplete; no conformance or readiness claim until mandatory obligations are established at their proper tiers.

## Resume

Read exact remote HEAD/CI. Verify new STORE-003 mapping in CI and measure bound-mutation proof cost. The restricted publication failure-injection regressions passed in CI 46437742129. Extend exact restricted publication to native/mixed and batch writes without READ_SOURCE. Retain VFS serialization and storage fences, not expanded source ACL. Audit lost acknowledgment, quota, restart and stale proof; continue independent C17–C21/C05/C08 work past the disconnect blocker.
