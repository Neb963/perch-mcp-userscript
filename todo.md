# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: incomplete; neither offline ready nor accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 atomic specification, hygiene and verification obligations. C14 and C16–C21 active; C15 requires C14; C22 requires C15 and C16–C21 (retain completed C22 work without closure); C23 then C24 require exact-head qualification. C25 owner-controlled.

## Verification

Last green full transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159): 942 passed; typecheck, capacity, packaging and Worker dry-run passed. Not strict qualification.

Previous candidate `d241b8b4f6cbe4ed55a91f324a1c51366e6f9b38` / tree `b0a3e69cfb23d5bec52e2899135f027c36533588` — [CI 46412325182](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46412325182): typecheck passed, 949 passed, one failed (direct workerd HTTP disconnect; neither ingress nor Workspace observes abort), zero skipped/cancelled. Capacity and packaging not run. [CI 46414688321](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46414688321) on `d3d7c5474c05d79e235a1d3cffa9f47127e39a45`: typecheck passed, 951 passed, one failed (same HTTP disconnect observer leak), zero skipped/cancelled. Capacity and packaging not run. Candidate `2f7ea96f9fb7f18e9b122382f70ffaa56459f0f9` / [CI 46416030143](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46416030143) adds deadline and unsettled-broker terminal fencing; typecheck passed, 953 passed, one failed (same direct HTTP disconnect), zero skipped/cancelled. Candidate `9e9373629fbf53b2ceaeb40cb97e93476a742a8c` / [CI 46416644243](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46416644243) reclaims expired delivery observer slots when callbacks do not execute; CI in progress at checkpoint. Current change makes strict conformance reject a filtered run that omits tracked regression test files. No claim of browser qualification.

## Active checklist

- [ ] C14/C16: complete restricted publication broker (COMPUTE+WRITE_SOURCE without READ_SOURCE); exact admitted access/permit/scope, no general storage read. Write-only transfer start/chunk/abort already implemented; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fencing.
- [ ] C15: after C14, prove recovery/build consumers; prune duplicate Resource runtime/routes/adapters, dependencies and obsolete transport paths.
- [ ] C16: scoped readiness, explicit Development consent, restricted permissions; preserve Grant ceilings.
- [ ] C17–C18: actual packaged Firefox privileged acquisition/publication, desktop/mobile/scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity and standard MCP image delivery.
- [ ] C19: verify deadline/terminal fencing checkpoint; add runtime lifecycle and module/declaration cases; packaged QuickJS Worker, staged writes, interruption/revocation/restart, source-free and restricted publication.
- [ ] C20: preview freshness/state/diagnostics, syntax unavailable/error branches and native/Firefox paths.
- [ ] C21: diagnose absent HTTP disconnect abort signal; preserve failing direct-socket test, investigate runtime response/SDK cancellation semantics; verify expired observer reclamation independently of execution deadline; immediate disconnect remains unqualified. Verify wait bounds, deadline, cancellation, restart, authorization and cost.
- [ ] C05/C06/C08/C09: compact SPEC without losing obligations/limits; finish independent atomic mandatory cases and tiers, exact clean-tree evidence, repository/package hygiene and fail-closed targeted CI. Retain temporary extraction until semantic review.
- [ ] C22: remaining governed src fetch, native Save verification, receipts, completion reserve, OAuth code 60s and capacity targets; no closure before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, isolated Firefox, final tree/package audit, temporary extraction/plan removal and final evidence.

## Blockers / deferred qualification

- Local checkout unavailable (GitHub DNS); use connector Git objects and offline PR CI, no local test claim. Actual packaged Firefox remains unqualified; synthetic fixtures are not browser evidence.
- Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production or preview calls/live effects/Grant changes.
- Atomic review incomplete; no conformance or readiness claim until mandatory obligations are established at their proper tiers.

## Resume

Read exact remote HEAD/CI. Implement operation-specific restricted publication using existing VFS journal and privileged authorization, not expanded source ACL. Separate internal before-image verification from guest-readable data; bind staged publication to exact Operation, Grant, Binding/Epoch, declared paths and one-use permit. Continue independent C17–C21/C05/C08 work past the disconnect blocker.
