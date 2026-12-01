# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14–C18, C20–C21 complete; C19 unit/integration verified with expanded packaged Firefox `[Browser]` scenarios queued next alongside remaining Browser obligations (`firefox-obligations.test.ts`). C22 requires C15 and C16–C21; retain prior valid C22 work. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Evidence

Prior baseline `daae31e`: C17–C18 complete (CI `46528...` passed, packaged `dist/perch-mcp-firefox.xpi` verified on `/usr/bin/firefox-devedition` 161.0b2).

C19–C21 verification & fixes:
- C19 unit/integration verified (`execution-worker.test.ts`, `execution.test.ts`, `private-compute.test.ts`, `remediation-compute.test.ts` all passed).
- C20 fixed `set_viewport_size` default 5s timeout bound (`apps/extension/src/development-preview.ts`) and added explicit `viewportRecovery` when a batch stops after viewport resizing before reset (`apps/extension/src/development-v2.ts`); verified `development-v2.test.ts` + `execution-native-preview.test.ts` (`54/54` pass) and `diagnostics-report.test.ts` + `wire-diagnostics.test.ts` + `remediation-execution-baseline.test.ts` (`29/29` pass).
- C21 audited `apps/gateway/src/delivery-wait.ts` & `workspace.ts` deliveryWaiters and passed `tests/unit/delivery-wait.test.ts` + `tests/integration/delivery-wait.test.ts` (`9/9` pass; zero SQL polling, subscriber wakeup, abort/restart/revocation/abandoned-slot cleanup verified).

## Active checklist

- [x] C14: restricted publication for native/mixed COMPUTE+WRITE_SOURCE and write-only page_eval/fetch_url/fetch_generator without READ_SOURCE; storage/recovery/retention/quota audit.
- [x] C15: retire duplicate Resource runtime/routes/adapters/dependencies, unused media handlers, and obsolete v1 execution paths/routes after C14 while preserving historical recovery and archival export.
- [x] C16: truthful scoped readiness, Development consent, restricted profiles and existing Grant ceilings.
- [x] C17–C18: packaged Firefox actual bound pixels, desktop/mobile, scaling/DPR/clipping/overlap, PNG/JPEG/WebP, integrity, scoped MCP image delivery.
- [ ] C19 (Browser remaining): unit/integration complete; add negative/declared/revocation/budget/restart packaged Firefox QuickJS Worker verification (`tests/browser/firefox-obligations.test.ts`).
- [x] C20: scoped integration cursor, freshness/state convergence, 5s viewport bound, batch `viewportRecovery`, native syntax/runtime telemetry and redaction.
- [x] C21: wait/cancel/restart/revocation and cost obligations, zero-polling wakeup and bounded cleanup.
- [ ] C05/C06/C08/C09: compress SPEC to 40–60 KB atomic obligations, complete repository/package hygiene, 100% conformance mapping + tests, proportionate fail-closed CI.
- [ ] C22: governed src fetch, native Save, receipts, completion reserve, OAuth code 60s, capacity targets and remaining mandatory cases.
- [ ] C23/C24: strict exact-head offline qualification, isolated packaged Firefox offline verification (`/usr/bin/firefox-devedition` 161.0b2), remove temporary extraction/plan artifacts, final clean verification & handoff.

## Blockers / deferred qualification

Real ChatGPT, Perchance and Cloudflare live production endpoints and native Save acceptance are owner-only (C25); offline verification uses isolated mocks/fixtures and offline packaged Firefox.

## Next action

Implement complete `[Browser]` verification suite in `tests/browser/firefox-obligations.test.ts` + `package.json` `test:browser` on real `dist/perch-mcp-firefox.xpi`, then execute C05/C06 (`SPEC.md` 40–60 KB atomic refactor + cross-repo hygiene) and C08/C09 (conformance completeness + CI hardening).
