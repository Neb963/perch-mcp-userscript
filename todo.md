# Current work

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46) (base `main`).
Candidate status: offline `Unit`, `Integration`, and packaged Firefox `Browser` conformance verified; live `Owner` acceptance (C25) requires explicit operator authorization.

## Phase status

C00–C23 complete; C24 final exact-head verification covers this commit across full offline checks, packaged Firefox XPI, and CI. Only owner-only C25 remains.

## Verified baseline evidence

- Exact code+CI head `0787704`:
  - GitHub Actions run `46863371228` (`Verify Perch MCP`) passed (`verify in 4m50s`): Node 22 full unit+integration (`offlineComplete: true`, `specificationComplete: true`, `73` clauses, `179` obligations, `333` cases), native/legacy v2 capacity benchmarks, artifact build + verification, and `wrangler deploy --dry-run`.
  - Local C22 verification: `BENCHMARK_HISTORIES=0,150,999,1000 BENCHMARK_NATIVE=true` (`14` native samples) and `npx wrangler deploy --dry-run --config apps/gateway/wrangler.jsonc` (`2261.71 KiB` / `448.81 KiB` gzip).
- Code head `477c6a3` (identical runtime/spec/test sources prior to C09 CI hardening):
  - Full unit+integration evidence (`967/967` pass, `0` fail, `0` skipped) + packaged Firefox XPI browser suite (`21/21` pass, `0` fail, `0` skipped).
  - Strict `scripts/audit-conformance.mjs --strict --require-browser`: `specificationComplete: true`, `offlineComplete: true`, `browserComplete: true` (`164` Unit, `142` Integration, `18` Browser PASS; `9` Owner `PENDING_OWNER`).

## Active checklist

- [x] C05: compress [SPEC.md](SPEC.md) (`60,708` bytes across `73` clauses / `179` atomic obligations / `333` cases).
- [x] C06: cross-repository historical context contamination audit and dead v1 retirement.
- [x] C08: 1:1 `SPEC.md` <-> [tests/conformance-cases.json](tests/conformance-cases.json) mapping across all `333` cases (`tests/browser/` tracked).
- [x] C09: CI workflow & verification-scope hardening (`.github/workflows/verify-userscript.yml`, `package.json`, `tests/unit/verification-scope.test.ts`).
- [x] C14–C22: screenshot capture, QuickJS compute, resource retirement, save/fetch/budget/dry-run verification.
- [x] C23: repository docs, operator guide, CI guidelines, and handoff hygiene (`node scripts/check-handoff.mjs`).
- [ ] C24: final exact-head qualification on this commit across offline, packaged Firefox, strict conformance, and CI.
- [ ] C25: owner-authorized live Firefox/ChatGPT/Perchance/Cloudflare acceptance, production deploy, and PR merge.

## Blockers / deferred qualification

Live ChatGPT OAuth interop, live Perchance editor/save behavior, Cloudflare account quotas/deployment, and unsigned persistent Firefox install checks remain `PENDING_OWNER` (C25) and must not be executed without explicit operator authorization.

## Next action

Run C24 full exact-head offline, packaged Firefox XPI, strict conformance, and CI verification on this commit; hand off to operator for C25 acceptance.
