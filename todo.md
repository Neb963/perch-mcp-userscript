# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: incomplete; neither offline ready nor accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 atomic specification, hygiene and verification obligations. C14 and C16–C21 active; C15 requires C14; C22 requires C15 and C16–C21 (retain completed C22 work without closure); C23 then C24 require exact-head qualification. C25 owner-controlled.

## Verification

Last green full transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159): 942 passed; typecheck, capacity, packaging and Worker dry-run passed. Not strict qualification.

Latest completed source [CI 46425513226](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46425513226), `c1f73f15c1bfccde7e5d230da8bc40f8caa71172` / tree `2f4020129fadf706f9a2d52bf63600893cf8bf4b`: typecheck passed; 961 passed, one failed (HTTP disconnect observer cleanup; ingress and Workspace abort absent), zero skipped/cancelled. Adapter-free Binding adoption regression passed. Structural report: 115 atomic obligations, 175 unresolved coverage tiers; specification/offline incomplete. Capacity/build not run. Restricted proof checkpoint `64cca5b9` [CI 46429247880](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46429247880) stopped at TypeScript narrowing of request permissions; corrected by snapshotting the validated array and adding negative proof parser tests. Exact-head CI pending. No storage effect is authorized by this addition alone.

## Active checklist

- [ ] C14/C16: complete restricted publication broker (COMPUTE+WRITE_SOURCE without READ_SOURCE); exact admitted access/permit/scope, no general storage read. Write-only transfer start/chunk/abort already implemented; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fencing.
- [ ] C15: after C14, prove recovery/build consumers; prune duplicate Resource runtime/routes/adapters, dependencies and obsolete transport paths.
- [ ] C16: scoped readiness, explicit Development consent, restricted permissions; preserve Grant ceilings.
- [ ] C17–C18: actual packaged Firefox privileged acquisition/publication, desktop/mobile/scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity and standard MCP image delivery.
- [ ] C19: verify denial compatibility, scoped staged visibility/discard cases and module integrity; add runtime lifecycle and remaining declaration cases; packaged QuickJS Worker, staged writes, interruption/revocation/restart, source-free and restricted publication.
- [ ] C20: independent ring redaction and structured regression passed; verify remaining bounds; finish freshness/state, cursor gaps, syntax unavailable/error branches and native/Firefox paths.
- [ ] C21: diagnose absent HTTP disconnect abort signal; preserve failing direct-socket test, investigate runtime response/SDK cancellation semantics; verify expired observer reclamation independently of execution deadline; immediate disconnect remains unqualified. Verify wait bounds, deadline, cancellation, restart, authorization and cost.
- [ ] C05/C06/C08/C09: compact SPEC without losing obligations/limits; finish independent atomic mandatory cases and tiers, exact clean-tree evidence, repository/package hygiene and fail-closed targeted CI. Retain temporary extraction until semantic review.
- [ ] C22: remaining governed src fetch, native Save verification, receipts, completion reserve, OAuth code 60s and capacity targets; no closure before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, isolated Firefox, final tree/package audit, temporary extraction/plan removal and final evidence.

## Blockers / deferred qualification

- Local checkout unavailable (GitHub DNS); use connector Git objects and offline PR CI, no local test claim. Actual packaged Firefox remains unqualified; synthetic fixtures are not browser evidence.
- Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production or preview calls/live effects/Grant changes.
- Atomic review incomplete; no conformance or readiness claim until mandatory obligations are established at their proper tiers.

## Resume

Read exact remote HEAD/CI. Verify restricted compute proof regression; implement operation-specific privileged preparation with exact admitted argument/segment digest and no source or key disclosure, then bounded staged-write transfer and one-use publication with the extracted private primitive. Retain VFS serialization and storage fences, not expanded source ACL. Separate internal before-image verification from guest-readable data; bind staged publication to exact Operation, Grant, Binding/Epoch, declared paths and one-use permit. Continue independent C17–C21/C05/C08 work past the disconnect blocker.
