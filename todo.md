# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14 and C16–C21 active. C15 requires C14. C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Latest completed [CI 46446930632](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46446930632), `06d400bcb1227feb8a97ee3f7dd76b5e738b622c` / tree `191d48e6071290fb3f021b06174ac7c8a9de57f2`: 975 pass, 1 fail, 0 skip; 73 groups, 151 atomic obligations, 254 cases, 173 unresolved tiers. HTTP disconnect observer remains registered (neither ingress nor status abort signal). Capacity/package not run. Latest checkpoint adds capture fence/deadline regressions; CI pending. Last green transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159) is not strict qualification.

## Active checklist

- [ ] C14/C16: restricted publication for native/mixed and batch COMPUTE+WRITE_SOURCE without READ_SOURCE. Scratch broker and write-only transfer start/chunk/abort retained; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fences and lost acknowledgments.
- [ ] C15: prove recovery/build consumers, retire duplicate Resource runtime/routes/adapters/dependencies and obsolete transport paths after C14.
- [ ] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
- [ ] C17–C18: verify new capture failure-release/publication-deadline cases; packaged Firefox actual bound pixels, desktop/mobile, scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity, scoped MCP image delivery.
- [ ] C19: packaged QuickJS Worker, source-free/restricted access, declared modules/files, staged writes, interruption/cancellation/revocation/restart, no source ACL expansion.
- [ ] C20: scoped integration cursor, freshness/state convergence, native syntax/runtime telemetry and redaction.
- [ ] C21: diagnose missing runtime disconnect signal; retain failing socket regression; independently verify bounded observer reclamation, wait/cancel/restart/revocation and cost.
- [ ] C05/C06/C08/C09: compress SPEC (atomic requirements, preserve bounds/branches), independent mandatory cases/tier, exact-tree evidence, repository/package hygiene, proportionate fail-closed CI. Temporary extraction remains until semantic verification.
- [ ] C22: governed src fetch, native Save, receipts, completion reserve, OAuth code 60s, capacity targets and remaining mandatory cases. Do not close before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, real isolated packaged Firefox where available, final tree/package audit and temporary extraction/plan removal.

## Blockers / deferred qualification

Local checkout failed GitHub DNS; connector Git objects and offline PR CI only. Real packaged Firefox capture/compute unqualified; synthetic evidence is not browser evidence. Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production/preview calls/live mutations/Grant changes.

## Next action

Inspect exact-head CI; continue C14 restricted native/mixed and batch publication without exposing source manifests/bytes, retaining canonical VFS serialization, original Grant proof and recovery fences. Continue independent C17–C21/C05/C08 work past disconnect blocker. Do not claim readiness with unresolved mandatory evidence.
