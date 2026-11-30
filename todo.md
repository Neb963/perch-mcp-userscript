# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14 and C15 complete; C16–C21 active (C16 earliest eligible). C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Prior baseline `ca1490b61582eef9d2a4b1891193c84642d931c2`: C14 complete; full tests + build + verify:artifacts passed.

C15 completed on this branch: retired `packages/resources` runtime seeding and Resource CRUD/tool routes while retaining read-only `GET /api/v1/admin/resources/export` and historical recovery; removed `apps/gateway/src/media/handler.ts`, `elevenlabs.ts`, and `apps/extension/src/public-media.ts` while retaining archival `HistoricalMusicArchive` cleanup/expiry; removed retired `/internal/resource-tool`, `/api/v1/tab/music*`, `/api/v1/tab/permit`, `generate_image`, `upload_file`, and v1 controller `executeOperation`/`supports`/`call` dispatch; verified negative 410/404/UPGRADE_REQUIRED paths, `tsc --noEmit`, unit/integration suites (clean-tree conformance pending commit), `npm run build`, and `npm run verify:artifacts`.

## Active checklist

- [x] C14: restricted publication for native/mixed COMPUTE+WRITE_SOURCE and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE; storage/recovery/retention/quota audit.
- [x] C15: retire duplicate Resource runtime/routes/adapters/dependencies, unused media handlers, and obsolete v1 execution paths/routes after C14 while preserving historical recovery and archival export.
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

Run exact-head test-evidence & conformance audit on C15 commit and push checkpoint to `origin/consolidation`, then execute C16 scoped capability/readiness projection and Development consent alignment.
