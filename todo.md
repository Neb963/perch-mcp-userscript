# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14–C16 complete; C17–C21 active (C17–C18 earliest eligible). C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Prior baseline `cdb7218f70c58cbe3a4eb42d3aa66b313c33f7f9`: C15 complete; all unit/integration tests except dirty-tree conformance passed pre-commit and clean `conformance.test.ts`, build, verify:artifacts passed.

C16 completed on this branch: unified admin & MCP capability projection via `projectWorkspaceCapabilities` (`assignments.ts`, `registry.ts`), replaced hardcoded `actualPixelCapture` with bounded observed state (`rollout/pixel-capture`), separated `SCOPE_DENIED`/auth outcomes from `TEMPORARY_FAILURE`/`NOT_SUPPORTED` (`runtime-tools.ts`, `controller.ts`), and rendered gateway-projected capability states, effective permissions, and non-elevating Grant reauthorization guidance (`operator-console.ts`). Verified C16 targeted tests (`controller.test.ts`, `operator-console.test.ts`, `remediation-status.test.ts`, `assignment-contract.test.ts`, `result-scope-v2.test.ts`, `oauth-manager-approvals.test.ts`, `manager-gateway.test.ts`, `gateway-capacity.test.ts`), `tsc --noEmit`, `build`, and `verify:artifacts`.

## Active checklist

- [x] C14: restricted publication for native/mixed COMPUTE+WRITE_SOURCE and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE; storage/recovery/retention/quota audit.
- [x] C15: retire duplicate Resource runtime/routes/adapters/dependencies, unused media handlers, and obsolete v1 execution paths/routes after C14 while preserving historical recovery and archival export.
- [x] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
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

Execute C17–C18 capture authorization/geometry/delivery audit and add isolated packaged Firefox DevEdition (`dist/perch-mcp-firefox.xpi`) browser capture + codec tests (`tests/browser/`).
