# Remediation branch checkpoint

Local branch `codex/perch-remediation` began at `25c035e895cf04173199be1a6a4e02d3a145842d`. The pinned audit baseline has the same source tree. The E0 preservation archive verified against all 22 manifest entries. Missing A01 incident originals and historical implementation-plan bytes remain evidence limitations under the owner’s E0.02 amendment. The preserved evidence and clause-level ledger are in `/workspace/work/perch-remediation-evidence`.

- R21 covers exact UTF-8 accounting in both Workspace storage authorities. Its committed workerd quota matrix passed 74 cases. R32 covers IndexedDB authority fencing and atomic publication. Real Firefox exercised invalidated queued writes, conflicting root commits and restart without discarding the surviving stage.
- R33 has locally verified installation and Binding accounting, full-size terminal and late-evidence reserves, restartable backfill and a durable Stop slot for each active Workspace. Firefox filled one Binding’s ordinary capacity and verified the other Binding could record Stop and complete the reserved receipt.
- R22 passed both directions of the historical/current package matrix with 13 Firefox cases per direction. The elapsed clock, receipt and legacy digest controls also passed. R07 seals ordered action plans, original segment identity and staged file bytes. Exhaustive per-tool acceptance is open.
- R23 now bounds pre-SDK Grant reservations and rejects malformed finite v2 consent while retaining the record. The pinned SDK seals completed exchanges and fences verified refresh-token revocation and confirmed code replay before cleanup. Real Worker fixtures verified cold alarm recovery, refresh costs, pending-code limits, concurrent active quota and restartable historic projection. A separate 35-case suite passed the original SDK token cost controls and interruptions before and after each Grant and token write. R25 preserves mixed-Grant OAuth lifetime and audience through restart, rollout flag removal and restoration, and execution pause. R66, R30, R11, R40 and R20 have partial implementation and focused evidence in the clause ledger.
- Exact checkpoint `d9f8c3c` passed build, artifact verification and all 23 packaged Firefox cases. The full offline run completed 1,049 tests with 1,020 passing and 29 failures. The strict auditor recognized the browser inventory and rejected the offline tier. Its reports and the runtime SQL trace remain in the evidence directory.
- Checkpoint `3e80540` passed strict conformance with 1,060 offline and 23 packaged Firefox cases. Its 30-minute soak completed 6,460 operations across 20 sessions with zero failures. Later checkpoints `b022bde` and `8bbf26a` each passed 23 packaged Firefox cases. The later source still requires exact offline qualification. Branch protection, deployment and Owner acceptance remain open.
- Checkpoint `3928920` passed exact artifact verification, 23 packaged Firefox cases and 33 focused SDK and admission cases. Its pinned OAuth SDK patch is verified at dependency installation and release build time. The unfiltered offline tier must be run on the next exact candidate.
- Checkpoints `5a34990` and `1610f9a` each passed all 23 packaged Firefox cases. The first adds ordered deterministic segment intents, and the second verifies negotiated action prerequisites and staged compute byte seals at the privileged store. A Cloud restart interrupted the unfiltered offline run for `5a34990`. Checkpoint `4430273` passed all 24 packaged Firefox cases, including queued strict transaction expiry and stage retention. Remaining preview intent, publication and mixed-package controls are tracked in the ledger.
- R24 verified recovery of legacy and Connector-scoped Grants in one durable decision. The repair preserves credentials, SDK records, ambiguous metadata and current Grant authority. Checkpoint `dc89564` passed strict local conformance with 1,099 offline and 24 Firefox cases. Its 30-minute soak completed 6,400 operations across 20 sessions with zero failures.
- R28 bound public retrieval permissions to the method and destination. Checkpoint `e068b91` passed artifact verification and 24 packaged Firefox cases. R23's independent lifecycle schedule passed 67 focused checks and 24 packaged Firefox cases on `1328e34`. Mixed-version acceptance and final release qualification remain open.
- Checkpoint `54e9d20` passed approval-allocation and same-origin completion controls, plus 24 packaged Firefox cases. Checkpoint `c985c30` passed the background pairing bridge and the historic XPI against the newer Worker. Checkpoints `beb8be3` and `91ef548` each passed 24 packaged Firefox cases for restricted QuickJS and UUID validation.
- R08 restricted preview, retrieval and import staging passed 49 focused checks and 24 packaged Firefox cases. The privileged store validates and freezes bytes before the controller requests publication. Checkpoint `41463c8` passed all 24 Firefox cases, including expiry inside a queued ordinary root transaction with the prior root and pending stage preserved.
- R12 retains the original accepted POST response before reading its body and records a grouped source publication before writing its individual step receipts. The latest focused checkpoint passed 71 checks. R14 operation supervision passed 27 focused checks on `6d9a7bc`. The completion-only capability and durable receipt outbox are open.
- R48 now uses a reproducible QuickJS build that allows trusted compilation and disables scoped guest dynamic compilation at engine entry. The heap and settlement changes passed 72 focused checks and the Firefox budget regression. The latest exact unfiltered and packaged qualification remains open.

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
