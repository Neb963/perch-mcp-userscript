# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Candidate: incomplete; not offline ready or accepted.

## Phase status

C00–C21 complete (including C05 atomic `SPEC.md` compression to ~59.9 KB across 73 clauses / 176 atomic obligations and C06 cross-repo historical hygiene + dead v1 `source-tools.ts`, `browser-store.ts`, `legacyToolDefinitions` retirement). C08, C09, C22, C23–C24 remain before owner-only C25.

## Evidence

- Prior baseline `9bd1943`: C19 packaged Firefox (`4/4` `npm run test:browser` pass).
- C05/C06 checkpoint:
  - Refactored `SPEC.md` from `120,756` bytes to `~59,900` bytes (`<= 60 KB`) preserving all `73` clauses, `176` atomic obligations, `257` existing conformance Case IDs, numerical bounds, error codes, and HTTP status invariants.
  - Audited `apps/`, `packages/`, `tests/`, `docs/` and removed dead v1 modules (`apps/extension/src/source-tools.ts`, `apps/extension/src/browser-store.ts`, `packages/contracts/index.ts`), retired `legacyToolDefinitions` / `validateEnvelope` while preserving historical `permissions` Grant vocabulary and recovery readers, and migrated unit tests onto `FilesystemV2`/`development-save`/`development-v2`.
  - Verified `npm run typecheck`, `156/156` migrated unit tests, `npm run build`, `npm run verify:artifacts` (`23` files, Miniflare health + Worker compute), and `node scripts/check-handoff.mjs`.

## Active checklist

- [x] C05: compress `SPEC.md` to 40–60 KB atomic obligations with zero semantic loss.
- [x] C06: final cross-repository historical context contamination audit & cleanup.
- [x] C14–C21: core product remediation, restricted publication, resource retirement, truthful readiness, packaged Firefox capture, QuickJS Worker, viewport/diagnostics, wait/cost bounds.
- [ ] C08: complete independent requirement-to-case conformance mapping across `[Unit]`, `[Integration]`, `[Browser]`, `[Owner]`.
- [ ] C09: CI workflow & verification-scope hardening.
- [ ] C22: audit and verify governed `src/` fetch, native Save, receipts, completion reserve, 60s OAuth code, capacity targets & remaining mandatory cases.
- [ ] C23/C24: clean exact-head offline qualification, remove temporary `.consolidation/`, final handoff checkpoint.

## Blockers / deferred qualification

Real ChatGPT, Perchance and Cloudflare live production endpoints and native Save acceptance are owner-only (C25); offline verification uses isolated mocks/fixtures and offline packaged Firefox. Note: C08 will map the 75 newly identified atomic Case IDs in `SPEC.md` into `tests/conformance-cases.json` and update `audit-conformance.mjs` to track `tests/browser/`.

## Next action

Execute C08 (`audit-conformance.mjs` Browser/evidence tracking + complete independent mapping/tests for all Case IDs in `SPEC.md`) followed by C09 CI hardening.
