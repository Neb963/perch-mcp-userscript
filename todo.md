# Remediation branch checkpoint

Branch `codex/perch-remediation`; [draft PR #47](https://github.com/Neb963/perch-mcp-userscript/pull/47). No merge, deployment, live migration, credential rotation or Owner acceptance is authorized.

- [Atomic requirement ledger](docs/remediation/ledger.json): all 77 packages, 687 requirements, 14 gates and 296 findings. The atomic status controls work and closure.
- [Session handover](docs/remediation/HANDOVER.md): detailed evidence, exact checkpoints and resume steps.
- [Prior detailed todo](https://github.com/Neb963/perch-mcp-userscript/blob/f8e7b506fab83a0f3142c6fff3493fa9ab365fb5/todo.md): retained historical context and previous active-work summaries.

## Current acceptance checkpoint

Latest hosted [run 47567580328](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47567580328) passed typecheck and 1425/1425 offline (including new R01 retirement), but 39/40 Firefox: combined R14 primary ACK absent. Strict release failed. Source checkpoint `2d627810904f73aecd117911d5fb6660a3be145d` corrects native Response fixture diagnostics and an independently reproduced metadata reserve race after primary/late body padding was released. Reduced production adapter event probe failed before and passed after the repair; actual Firefox and compatibility pending. See HANDOVER for exact evidence.

Independent actual archive audit of run 47560675085 passed all artifact/manifest/hash/inventory checks. Reduced actual-code Node witnesses passed R14 quota/replay (1/1) and R01 (8/8, including 38 fan-in schedules); first R14 harness failure retained. These are not new packaged qualification. See ledger/HANDOVER for exact digests. Main branch protection remains inaccessible.

Source commit `e87017e52a4988e8a0ca9a57eb75099eb470f637` (tree `2dfc4e74f74a11fc3b223d6583a7c71a3fdf67dc`) adds exact unpublished Port-token retirement and five privileged-runtime failure schedules, with 2/16/20 concurrent rebind checks. Exact tests pending. [Run 47566366630](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47566366630) on the preceding corrected handoff passed engineering documents and typecheck; offline/Firefox results not yet observed.

## Prior R14 checkpoint

Source/test commit `ba54596b52ae3f02f70681a94058c111956a31f3`, tree `d1c2a2e955a9c19c18e65c300e7614cbed55113b`: production CompletionOutbox and real Firefox IndexedDB capacity regression. It checks both reserved receipts under another Binding's physical exhaustion, denial of new intent, original uncertain receipt, late verified evidence, lost response and Firefox restart.

[Runs 47565951192](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47565951192) and [47566206632](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47566206632) stopped at the 8 KiB todo limit, before typecheck or tests. This condensed handoff fixes the size violation; exact rerun required. The original qualification checks are unchanged.

Latest full passing historical checkout: `2874209648c18027e5c9be8cf4a88b2d47d2bc40`, [run 47560675085](https://github.com/Neb963/perch-mcp-userscript/actions/runs/47560675085). 1424 offline, 39 packaged Firefox and 3 mixed-direction cases passed; exact-tree marker passed. Strict audit: 525 cases, 27 unresolved Owner obligations. Native lifecycle optimization targets remain UNMET. This is not qualification of subsequent source changes.

## Active work

- [ ] R14.03: execute the repaired real-IDB and transactional repeated-refill regression; verify metadata reserve, final ACK and mixed/rollback safety. Do not close from reduced evidence.
- [x] R15 atomic requirements verified at the prior full pass, including original-document Save, capacity refusal, exact replay, retained digest and mixed package directions. Activation remains gated by R14 and all preservation/release gates.
- [ ] R01: execute newly added unpublished-token regression, then complete packaged stale preflight, real navigation, Port replacement and receipt-only teardown across restart. Prior packaged navigation, Workerd release retry, suppression ACK failure and pairing fences passed.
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
