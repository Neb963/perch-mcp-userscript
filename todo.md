# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C13 recorded complete except reopened C05/C06/C08/C09 obligations (atomic specification, hygiene, verification). C14–C21 complete including packaged Firefox `[Browser]` obligations (`npm run test:browser` `4/4` pass on `/usr/bin/firefox-devedition` 161.0b2). C22, C23–C24 remain before owner-only C25.

## Evidence

- Prior baseline `240ae78`: C19 (Unit/Int) + C20 + C21 verified and pushed.
- Browser milestone:
  - Fixed real-Firefox Xray array `.map()` failure in `apps/extension/src/preview.ts` `withEditorSyntax()`.
  - Added `LEASE_LIFECYCLE_CHANNEL` (`runtime.Port`) disconnect release fallback across `apps/extension/src/{protocol,background-runtime,state-broker,storage-lease-authority}.ts` and permitted `POST /api/v1/tab/release` for extension origin in `apps/gateway/src/index.ts`.
  - Adjusted `execute_js` compute reply margin in `apps/extension/src/development-v2.ts` and `computeReadWrite` timeout in `tests/browser/firefox-xpi.test.ts`.
  - Added `tests/browser/firefox-obligations.test.ts` and `npm run test:browser`; verified `4/4` pass (`195.7s`) covering lifecycle/restart persistence/recovery export/revocation, QuickJS declarations/publication/budget/OOM, chunked `FS-005`, `PREVIEW-004` diagnostics/syntax/navigation, cross-origin desktop/mobile PNG/JPEG/WebP capture, and HiDPI DPR=2 capture.

## Active checklist

- [x] C14–C18, C20–C21: core product remediation, restricted publication, resource retirement, truthful readiness, packaged Firefox capture, viewport/diagnostics, wait/cost bounds.
- [x] C19: packaged Firefox QuickJS Worker + negative/declared/revocation/budget/restart verification (`4/4` `npm run test:browser` pass).
- [ ] C05: compress `SPEC.md` to 40–60 KB atomic obligations with zero semantic loss.
- [ ] C06: final cross-repository historical context contamination audit & cleanup.
- [ ] C08: complete independent requirement-to-case conformance mapping across `[Unit]`, `[Integration]`, `[Browser]`, `[Owner]`.
- [ ] C09: CI workflow & verification-scope hardening.
- [ ] C22: audit and verify governed `src/` fetch, native Save, receipts, completion reserve, 60s OAuth code, capacity targets & remaining mandatory cases.
- [ ] C23/C24: clean exact-head offline qualification, remove temporary `.consolidation/`, final handoff checkpoint.

## Blockers / deferred qualification

Real ChatGPT, Perchance and Cloudflare live production endpoints and native Save acceptance are owner-only (C25); offline verification uses isolated mocks/fixtures and offline packaged Firefox.

## Next action

Execute C05 (`SPEC.md` 40–60 KB atomic refactoring against `.consolidation/extraction.tsv`) followed by C06 cross-repo hygiene audit, rebuild artifacts, and push verified checkpoint.
