# Remediation branch checkpoint

Branch `codex/perch-remediation`; [draft PR #47](https://github.com/Neb963/perch-mcp-userscript/pull/47). No merge, deployment, live migration, credential rotation or Owner acceptance is authorized.

- [Atomic requirement ledger](docs/remediation/ledger.json): all 77 packages, 687 requirements, 14 gates and 296 findings. The atomic status controls work and closure.
- [Session handover](docs/remediation/HANDOVER.md): detailed evidence, exact checkpoints and resume steps.
- [Prior detailed todo](https://github.com/Neb963/perch-mcp-userscript/blob/f8e7b506fab83a0f3142c6fff3493fa9ab365fb5/todo.md): retained historical context and previous active-work summaries.

## Current acceptance checkpoint

[Focused run 47588422708](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47588422708) at `d9f38cf0b527abfa9eb638e5d89491247137a8e8` passed 107/107 offline, 5/5 real Firefox storage, 1/1 actual background restart/Port retirement, 1/1 retained-v3 rollback and exact typecheck/build/verifier. Both positive and negative lifecycle archives independently verified. R01.12/.13/.14/.18/.19 implemented; .01-.04 remain open. Full exact qualification 47588422721 separate and not yet verified.

[Focused run 47587524483](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47587524483) at `13720b1cd29875658de0a0c471c1105b8a13472b` passed 72/72 offline, 5/5 real Firefox storage cases and 1/1 protected v3 retained-profile rollback/upgrade, typecheck and exact build/package checks. Independently downloaded and audited both recent focused evidence archives. Predecessor preserves pending v3 bytes without relay; upgraded XPI settles exact late receipt with one effect. R14.03 implemented. Full exact qualification 47587524486 remains open; no activation or release gate promoted.

## Prior R14 checkpoint

Source/test commit `ba54596b52ae3f02f70681a94058c111956a31f3`, tree `d1c2a2e955a9c19c18e65c300e7614cbed55113b`: production CompletionOutbox and real Firefox IndexedDB capacity regression. It checks both reserved receipts under another Binding's physical exhaustion, denial of new intent, original uncertain receipt, late verified evidence, lost response and Firefox restart.

[Runs 47565951192](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47565951192) and [47566206632](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47566206632) stopped at the 8 KiB todo limit, before typecheck or tests. This condensed handoff fixes the size violation; exact rerun required. The original qualification checks are unchanged.

Latest full passing historical checkout: `2874209648c18027e5c9be8cf4a88b2d47d2bc40`, [run 47560675085](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47560675085). 1424 offline, 39 packaged Firefox and 3 mixed-direction cases passed; exact-tree marker passed. Strict audit: 525 cases, 27 unresolved Owner obligations. Native lifecycle optimization targets remain UNMET. This is not qualification of subsequent source changes.

## Active work

- [x] R14.03: real Firefox and transactional repeated-refill regression passed. Protected v3 downgrade and upgrade passed; full mixed-direction qualification remains separate.
- [x] R15 atomic requirements verified at the prior full pass, including original-document Save, capacity refusal, exact replay, retained digest and mixed package directions. Activation remains gated by all preservation/release gates.
- [ ] R01: same-document real background rebind/Port retirement now passes, and only R01.01-.04 remain. Added scoped journal/permit/readback and Operator ownership fences; exact tests pending. Complete immutable session identity and exhaustive callback/await ownership fences; retain negative release diagnostics and receipt-only evidence.
- [ ] R09: complete original browser journal proof and append-only migration; preserve Holds when proof is absent or contradictory.
- [ ] R66 causal matrix across Pause/restart and R31 bounded publication/compute view. Tracked stage and cached-proof controls passed; full measurement/fault matrix remains open.
- [ ] R56 prepared Activity reserve beyond 60 bound Workspaces; R59 native metadata bounds; R76 performance matrix and unmet native cost targets.
- [ ] R16 historical reconciliation and activation/rollback; retired-scope retry, protected notice allocation and historical overflow controls passed in both Workerd modes.
- [ ] R18 native boundary cancellation, undispatched receipt and predecessor exposure controls; remaining full matrix.
- [ ] R10 rebind, response-loss and all-surface qualification; exact authority and writer contention tests passed both modes.
- [ ] R19 Gateway-correlated journal acknowledgement and retention; exact local root, retry and stale journal isolation controls passed.
- [ ] R17 separate active/queued limits; complete byte, Hold and rollback matrix.
- [ ] G09 dependency updates and parser bounds; exact locked dependency and packaged descriptor checks; remaining stale identifier, allocation and CPU matrices.
- [ ] All remaining dependency-ordered packages and G01-G09. Retain all failed evidence, 27 Owner obligations and authorized E0.02 amendment. Historical A01 incident files and implementation-plan bytes remain unavailable.

Direct Git checkout and npm registry DNS remain unavailable in this sandbox. Use exact authenticated hosted CI, not inferred or fabricated test evidence. Keep the ledger and handover current and this active index under 8 KiB.
