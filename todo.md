# Remediation branch checkpoint

Local branch `codex/perch-remediation` began at `25c035e895cf04173199be1a6a4e02d3a145842d`. The pinned audit baseline has the same source tree. The E0 preservation archive verified against all 22 manifest entries. Missing A01 incident originals and historical implementation-plan bytes remain evidence limitations under the owner’s E0.02 amendment. The preserved evidence and clause-level ledger are in `/workspace/work/perch-remediation-evidence`.

- R21 covers exact UTF-8 accounting in both Workspace storage authorities. Its committed workerd quota matrix passed 74 cases. R32 covers IndexedDB authority fencing and atomic publication. Real Firefox exercised invalidated queued writes, conflicting root commits and restart without discarding the surviving stage.
- R33 has verified installation and Binding accounting with terminal and Stop reserves. Per-active-Binding control reserves and late-evidence conversion remain open. R22, R66, R30, R11, R40 and R20 also have partial implementation and focused evidence. The clause ledger records their remaining work and dependency edges.
- Exact checkpoint `d9f8c3c` passed build, artifact verification and all 23 packaged Firefox cases. The full offline run completed 1,049 tests with 1,020 passing and 29 failures. The strict auditor recognized the browser inventory and rejected the offline tier. Its reports and the runtime SQL trace remain in the evidence directory.
- Follow-up checks exercise the corrected MCP fixtures, first-admission SQL read budget, lost cancellation response and monotonic-clock fixture. The next clean tree requires unfiltered qualification again. No branch protection, deployed version or Owner acceptance is verified for this branch.

## Previous consolidation checkpoint

Branch `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46) (base `main`).

C00–C23 implementation complete as recorded in prior checkpoints; C24 exact-head qualification pending. Owner explicitly authorizes merge and Cloudflare Git-integration deployment only after C24 passes. C25 live acceptance remains operator-controlled.

## Active checklist

- [x] Identify redeployment requirement: changed gateway runtime, shared contract and compatibility flag.
- [x] Add packaged Firefox to full CI, strict exact-source conformance before release publication, full history benchmarks and Cloudflare production Version ID correlation; verify these changes in CI.
- [x] Correct PERF-003 authority and replace the short cursor-test surrogate with a required 20-session, 30-minute v2 soak; record actual SQL targets and zero-operation OAuth KV-write assertions. Exact-head CI must verify these changes.
- [ ] Observe all mandatory exact-head CI results, including Browser evidence and artifact hashes. Correct failures without weakening SPEC.
- [ ] Verify final PR HEAD/tree and main baseline, preserve compatible rollback, merge qualified PR, verify Cloudflare GitHub build and live readiness correlation.
- [ ] Deliver matching qualified XPI, manifest, checksums and operator procedure. C25 owner acceptance remains pending.

## Evidence and blockers

- [CI 46863371228](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46863371228), preceding code head `0787704`: 967 pass, 0 fail/skip; specificationComplete and offlineComplete true; Browser not verified by CI. Prior local Browser pass was reported at `477c6a3` but exact-current runner evidence is not accessible.
- [CI 46864895520](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46864895520), `bfc2c65`: documentation-only; no candidate artifact. Superseded XPI is not final.
- Prior native full lifecycle at history 0 measured 218R/47W before separate cleanup; 120R/40W target UNMET. Legacy equivalent v2 measured 251R/77W. Restore the original optimization-target classification (baseline `b3b7877`, `docs/v0.3/PERCH-MCP-V0.3-IMPLEMENTATION-SPEC.md` §8.1 and `docs/optimization/PERCH-MCP-OPTIMIZATION-PLAN.md` §2.1); hard isolation, latency and correctness gates are unchanged. Prior short SQL cursor test did not prove the mandatory soak.
- Local environment cannot resolve GitHub or execute Firefox; use full PR CI. Connector cannot manually dispatch workflow. Do not merge on incomplete, failed or missing mandatory evidence.

## Resume

Inspect exact remote HEAD and full CI results; finish C24 before authorized merge. Verify deployment Version ID against the Cloudflare production check for merged commit. No account/provider effects or live operator acceptance by the agent.
