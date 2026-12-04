# PERCH remediation handover

This handover and the [requirement ledger](ledger.json) are the in-repository resume point for `codex/perch-remediation`. The ledger records all 77 packages, 687 atomic requirements, five preservation gates, and nine qualification gates. It includes the ordered prerequisites, acceptance criteria, migration constraints, implementation references, and verification collected so far. The atomic status is the authority for whether work remains. A package can have passing tests and open clauses at the same time.

## Current checkpoint

The latest implementation commit at this handover is `5f916c38d19e34a5fc739ded650c9690f37e50ab`, tree `6d39ea0047796486ad68a60eb0f79bcc0cba1b53`. It was pushed and matched the GitHub remediation ref. The observed `main` baseline was `25c035e895cf04173199be1a6a4e02d3a145842d`, with the same tree as the pinned audit source. The branch has no authorized merge, deployment, or Owner acceptance.

| Checkpoint | Observed verification | Work still open |
| --- | --- | --- |
| `aa70c10` | 1,252 offline checks, 33 packaged Firefox checks, strict inventory audit, artifact verification, and local Worker dry run. The 30-minute soak ran 6,560 operations across 20 sessions with zero failures. | Qualification is specific to this historical candidate. All 27 Owner obligations were open. |
| `9309776` | All 1,257 offline checks passed. | Firefox failed on initial operator host-policy loading. `5d17b61` repaired that fixture. |
| `5d17b61` | All 1,264 offline checks passed, including the 30-minute soak. | The packaged run read active capture or preview receipts as terminal. |
| `cb7bbfc` | All 1,272 offline and 33 packaged Firefox checks passed. The strict audit accepted both inventories. The soak completed 6,380 operations across 20 sessions with zero failures. | All 27 Owner obligations were open. The next release candidate requires its own qualification. |
| `ca856f3` | 32 of 33 packaged checks passed. | The older HiDPI fixture read `RUNNING` as terminal. `67c9a43` passed eight targeted checks after following the original Operation to settlement. |
| `26cb71e` | All 33 packaged Firefox checks passed. | Full exact qualification is still pending. |
| `67c9a43` | The targeted preview and capture fixture passed. The full packaged run retained its failures. | A separate QuickJS write reached the original 10-second Operation deadline in the full run. Reproduce in a dedicated exact fixture with no competing soak, then inspect the causal trace before changing the code or test. |
| `d48bbe2` | All 119 focused checks passed. Build and artifact verification passed. | Packaged operator staging and full exact qualification are pending. |
| `ee20da5` | All 72 focused Workerd and SQLite checks passed, plus typecheck and static specification audit. The focused run includes two dedicated R15 regressions. | Canonical retention clocks and exact final package qualification are pending. |
| `f31dd99` | All 162 Firefox outbox, storage, and Workerd checks passed, plus typecheck and static specification audit. Signed Gateway controls preserve original UNKNOWN and PARTIAL receipts and accept exact later observations. | The real packaged two-receipt schedule, mixed XPI rollback matrix, and authorized export for an unacknowledged local body are pending. |
| `ca28b12` | All 98 focused admission, receipt, migration and compatibility checks passed. The baseline regression reproduced a fabricated UNKNOWN under both storage modes. | The exact latest qualification and the canonical retention clock for ordinary summaries are open. |
| `17a343c` | All 107 timing and migration checks and 21 setup and outbox checks passed. The time-boundary oracle failed on the preceding source in both storage modes. | Full legacy-observation backfill and exact packaged qualification remain open. |
| `b020f6b` | All 115 sealed-plan, dispatch and receipt checks passed. A lost Registry acknowledgement releases the original reservation only under the explicit non-exposure proof. The cold exposed mutation and legacy ambiguity retained their Holds. | The shared live Hold decision, read-only timeout result, and historical proof migration are pending. |
| `5f916c3` | All 141 combined cases, three native controls, and two final focused checks passed. The previous checkpoint failed both read-only regressions. The strict static mapping accepted the revised shared selector. | Historical Hold proof migration and predecessor projection refresh are open. Exact packaged requalification remains pending. |

For `aa70c10`, the Firefox XPI SHA-256 is `ac4a49f7b4dc250216d8d1b29078ae78dde8949fab15c7578ba2a511463b60b1` and the Cloudflare ZIP is `15ae9331c3952d4211fa0022ab7ef04453413bffdbb2aa5d64d1de416f1abba7`. For `d48bbe2`, the corresponding checksums are `c2f61b38c3da650ef00b7b55a9b1b1b50f7b839446864dbb971d61f85903e473` and `c538efb3d4d1f09ae7700e205e074b15fbf963033ca5a1db3061846f4e93547a`. Neither candidate has a qualified production rollback designation. Earlier artifacts can be compatibility fixtures under the migration rules in the ledger.

## Resume here

1. Read [AGENTS.md](../../AGENTS.md), [SPEC.md](../../SPEC.md), [CI guidelines](../../ci-guidelines.md), and the ledger. Verify local worktree status and fetch the actual GitHub remediation ref. Resolve any newer checkpoint before choosing work. The ledger records completed tests so they need only be rerun when the changed source or an acceptance gate requires it.
2. Finish the R09 predecessor migration. The prospective classifier in [effect-policy.ts](../../packages/contracts/src/effect-policy.ts), [workspace.ts](../../apps/gateway/src/workspace.ts), and [registry.ts](../../apps/gateway/src/registry.ts) is bound to the exact original permit and terminal scope. Build a bounded dry run that reviews historical Holds by the immutable tool, arguments, plan, exact receipt and available journal evidence. Append a verified reclassification without replacing the original terminal outcome. Keep missing or contradictory evidence and reservations under the original authority. Verify the derived proof in both storage authorities and Activity, including restart and rollback.
3. Qualify the R14 and R15 delivery boundary in [completion-outbox.ts](../../apps/extension/src/completion-outbox.ts), [operation-journal-access.ts](../../apps/extension/src/operation-journal-access.ts), and [workspace.ts](../../apps/gateway/src/workspace.ts). The Firefox outbox reserves one bounded stronger observation before execution. Version 1 receipts remain readable, while version 2 is required to deliver a protected observation. Run the exact packaged two-receipt restart and the compatibility matrix. The existing Setup export now has an owner-route control that verifies the exact unacknowledged body and excludes the completion credential. Finish the bounded full predecessor-observation inventory after checking the exact historical schema wording.
4. Finish R66 independently while blocked packages wait for their prerequisites. Cover the causal matrix in browser background and Gateway with scrubbed trace metadata. Close the G08 incident-specific claims only with primary evidence. R31 bounded publication and R56 prepared Activity drain are also locally actionable. Use each package's `next_step` in the ledger before starting change work.
5. Continue the package dependency order recorded in the ledger. A prerequisite blocks only the dependent portion. For R39, retain scoped staged imports across reload and explicit Binding selection. Use fixed privileged stage commands and bounded chunks under the existing broker. The controller recovery proof already requires the original journal, path, digest, base revision, Binding, and Epoch. Keep ambiguous legacy rows available for owner inspection.

## Repeatable verification

Use the locked dependencies, Node 22, locally provisioned Firefox Developer Edition, and isolated Workerd and browser fixtures. The last recorded local toolchain used Node `22.23.5` and Firefox Developer Edition `153.0b13`. Run the following in a clean, detached worktree for the exact candidate. Keep evidence outside the checkout so it stays clean. Set `evidence` to a private absolute output directory before running the qualification commands.

```sh
npm ci --no-fund
npm run typecheck
npm run build
npm run verify:artifacts
npx wrangler deploy --dry-run --config apps/gateway/wrangler.jsonc
node scripts/run-test-qualification.mjs offline "$evidence/offline.json" "$evidence/offline-manifest.json"
node scripts/run-test-qualification.mjs browser "$evidence/browser.json" "$evidence/browser-manifest.json"
node scripts/audit-conformance.mjs --strict --require-browser \
  --evidence "$evidence/offline.json" --offline-run-manifest "$evidence/offline-manifest.json" \
  --browser-evidence "$evidence/browser.json" --browser-run-manifest "$evidence/browser-manifest.json" \
  --out "$evidence/conformance.json"
```

The latest focused R15 command is `node --import tsx --test --test-concurrency=2 tests/integration/{remediation-running-ack,admission-delivery,workspace-native,remediation-operator-fence}.test.ts tests/unit/{workspace-native,gateway-media}.test.ts`. It runs the actual Gateway and both storage contexts used by the focused suite. For R13, use the same test runner with unit files `controller`, `browser-core`, `operator-recovery`, `binding-storage`, and `editor-manager`, plus `tests/integration/remediation-operator-fence.test.ts`.

Use the release workflow's pinned versions and actual history, capacity, and storage-mode dimensions for final qualification. Run the full 30-minute soak once per candidate without another capacity soak competing for local fixture resources. Keep source, package hashes, effective mode and release evidence tied to the same commit and tree. Earlier exact source evidence is historical. The native SQL optimization target remains open. A focused R15 ingress sample measured 188 reads and 47 writes for the Workspace, against the historical 120-read and 40-write optimization targets for the designated workload. The exact R76 workload is still required. Preserve reported optimization misses alongside hard-gate results.

## Preservation and release boundaries

- E0.02 verified all 22 preservation manifest entries. The original A01 diagnostic JSON, complete live receipt chain, original reproduction scripts, and historical implementation-plan bytes remain unavailable. Continue unaffected work under the Owner amendment. The ledger retains verification provenance and archive digests. Raw source, credentials, private captures, incident archives, and logs with sensitive data stay in authorized evidence storage.
- Preserve existing installation identity, pairing and SDK records, original Grants, native files, Roots, Holds, receipts, pending reservations, stages, and raw ambiguous records. Scope retirement and GC require exact reachability proof and an independently verified generation. Any unverifiable protected evidence remains available for recovery.
- Start migrations with compatible readers. Persist version, phase, cursor, source and target generation, verified row and byte counts, last safe checkpoint, and a fixed error code. Verify old and new representations, changes during backfill, and restart at every durable boundary. Drain-only admission preserves completion, Stop, cancellation and authorized recovery. A code rollback requires compatible readers and writers for every activated generation.
- Exercise actual module and packaged effect boundaries before and after the last await, at commit, and after lost acknowledgement. Include scope, ordering, persistence, capacity, exact expiry, privacy and release-oracle counterexamples. Keep failed or incomplete evidence in the ledger. The dry run is an isolated build check. Production writes, deployment, activation, merge, live migration, and Owner acceptance remain separately controlled.
- G01–G09 are tracked individually. The current GitHub identity could not verify branch-protection rules. G07 requires authorized live and Owner evidence. G08 requires original incident evidence. Local tests and production-independent qualification can continue while those gates are open.

## Record every checkpoint

Update `ledger.json` and this handover on the remediation branch at each checkpoint. Enter the code commit and tree, exact requirement statuses, matching test names or evidence summaries, remaining blockers, and the next runnable action. A package can contain a published unfinished change with an explicit unverified or partial status. Group that change with a ledger update or follow its code commit immediately with the ledger checkpoint. Confirm the remote SHA after pushing. A ledger-only commit does not replace the implementation or test-evidence commit it documents.

Run `node scripts/validate-remediation-ledger.mjs` before pushing the ledger. Raw logs remain optional inputs when resuming planned work. Reproduce a missing raw witness before granting it new qualification credit. Keep test failure counts and package incompatibilities visible across handovers.
