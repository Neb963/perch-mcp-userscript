# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14 and C16–C21 active. C15 requires C14. C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Exact-head [CI 46449411031](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46449411031), `97df5733d8fcd1543f0ab1e75e95dcf42fe29c9a` / tree `741f2f4fe3e568f587037b098f67eec063b68543`: 977 pass, 1 fail, 0 skip; HTTP disconnect regression still fails with neither ingress nor status abort signal. Exact-XPI QuickJS Node Worker and independent artifact verification passed; not real Firefox evidence. New checkpoint corrects structured batch failure stop/ledger classification, including contradictory effect evidence and earlier committed effects; matrix regression awaits [CI 46452345415](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46452345415); static typecheck passed. Socket regression now uses an explicit abortive TCP reset after the observer attaches, without lowering the cleanup or effect-preservation assertions.

Latest completed [CI 46448550536](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46448550536), `73ecb64eff71072298173237794950dab52c9bd5` / tree `74a6d0689cac5df2ddfd0fea9532380fa4a8cb54`: 977 pass, 1 fail, 0 skip; both new capture fence/deadline regressions pass. 73 groups, 152 atomic obligations, 257 cases, 173 unresolved tiers. HTTP disconnect observer remains registered (neither ingress nor status abort signal). Capacity/package not run. Latest checkpoint adds exact-XPI QuickJS Worker integration execution and independent artifact verification; CI pending. Last green transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159) is not strict qualification.

## Active checklist

- [ ] C14/C16: restricted publication for native/mixed and batch COMPUTE+WRITE_SOURCE without READ_SOURCE. Scratch broker and write-only transfer start/chunk/abort retained; commit requires READ_SOURCE per MCP-002. Audit original-scope recovery, migration, terminal retention, quota/restart/writer fences and lost acknowledgments.
- [ ] C15: prove recovery/build consumers, retire duplicate Resource runtime/routes/adapters/dependencies and obsolete transport paths after C14.
- [ ] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
- [ ] C17–C18: capture failure-release/publication-deadline unit cases passed; packaged Firefox actual bound pixels, desktop/mobile, scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity, scoped MCP image delivery.
- [ ] C19: verify exact-XPI Worker integration probe (not Firefox), then actual packaged Firefox QuickJS Worker, source-free/restricted access, declared modules/files, staged writes, interruption/cancellation/revocation/restart, no source ACL expansion.
- [ ] C20: scoped integration cursor, freshness/state convergence, native syntax/runtime telemetry and redaction.
- [ ] C21: diagnose missing runtime disconnect signal (harness already opts in to enable_request_signal; exact socket reset regression pending, retain 2.5s cleanup bound); retain failing socket regression; independently verify bounded observer reclamation, wait/cancel/restart/revocation and cost.
- [ ] C05/C06/C08/C09: compress SPEC (atomic requirements, preserve bounds/branches), independent mandatory cases/tier, exact-tree evidence, repository/package hygiene, proportionate fail-closed CI. Temporary extraction remains until semantic verification.
- [ ] C22: governed src fetch, native Save, receipts, completion reserve, OAuth code 60s, capacity targets and remaining mandatory cases. Do not close before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, real isolated packaged Firefox where available, final tree/package audit and temporary extraction/plan removal.

## Blockers / deferred qualification

Local checkout failed GitHub DNS; connector Git objects and offline PR CI only. Real packaged Firefox capture/compute unqualified; synthetic evidence is not browser evidence. Real ChatGPT/Perchance/Cloudflare and native Save acceptance owner-only. No merge/deploy/production/preview calls/live mutations/Grant changes.

## Next action

Inspect exact-head CI; continue C14 restricted native/mixed and batch publication without exposing source manifests/bytes, retaining canonical VFS serialization, original Grant proof and recovery fences. Continue independent C17–C21/C05/C08 work past disconnect blocker. Do not claim readiness with unresolved mandatory evidence.
