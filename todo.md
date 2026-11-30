# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14 and C16–C21 active. C15 requires C14. C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Prior baseline `8b0078f53b917c396c5ae9962bd3e02e69948f28`: 981 pass, 0 fail, 0 skip; build and verify:artifacts passed; 73 groups, 152 obligations, 257 cases, 172 unresolved (49 `MISSING_CASE`, 116 `UNREVIEWED_OBLIGATIONS`, 1 `MISSING_RESULT`).

C14 completed on this branch: shared VFS helpers (`vfs.ts`), restricted native & mixed (`COMPUTE + WRITE_SOURCE` without `READ_SOURCE`) publication in `private-compute.ts` & `development-v2.ts`, write-only (`WRITE_SOURCE` without `READ_SOURCE`) `page_eval` (`resultPath: scratch/...`), `fetch_url` (`scratch/...` & `src/...`), and `fetch_generator` (`imports/...`) via `writePublication`/`RestrictedPrivateWrite`, plus conformance selector fix for `COMPUTE-002:restricted-sdk-controller-journal`. Audited checkpoint/transfer/operation retention, original-scope recovery, and quota/CAS fences; full unit+integration+build+artifact verification executed locally.

## Active checklist

- [x] C14: restricted publication for native/mixed COMPUTE+WRITE_SOURCE and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE; storage/recovery/retention/quota audit.
- [ ] C15: retire duplicate Resource runtime/routes/adapters/dependencies, unused media handlers, and obsolete v1 execution paths/routes after C14 while preserving historical recovery and archival export.
- [ ] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
- [ ] C17–C18: packaged Firefox actual bound pixels, desktop/mobile, scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity, scoped MCP image delivery.
- [ ] C19: actual packaged Firefox QuickJS Worker, source-free/restricted access, declared modules/files, staged writes, interruption/cancellation/revocation/restart, no source ACL expansion.
- [ ] C20: scoped integration cursor, freshness/state convergence, native syntax/runtime telemetry and redaction.
- [ ] C21: verify full wait/cancel/restart/revocation and cost obligations, including graceful close and bounded cleanup.
- [ ] C05/C06/C08/C09: compress SPEC to 40–60 KB atomic obligations, complete repository/package hygiene, 100% conformance mapping + tests, proportionate fail-closed CI.
- [ ] C22: governed src fetch, native Save, receipts, completion reserve, OAuth code 60s, capacity targets and remaining mandatory cases.
- [ ] C23/C24: strict exact-head offline qualification, isolated packaged Firefox offline verification (`/usr/bin/firefox-devedition` 161.0b2), remove temporary extraction/plan artifacts, final clean verification & handoff.

## Blockers / deferred qualification

Real ChatGPT, Perchance and Cloudflare live production endpoints and native Save acceptance are owner-only (C25); offline verification uses isolated mocks/fixtures and offline packaged Firefox.

## Next action

Run exact-head test-evidence & conformance audit on C14 commit and push checkpoint to `origin/consolidation`, then execute C15 retirement of duplicate Resource implementations, unused media handlers, and obsolete v1 routes/adapters.
