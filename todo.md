# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: implementation incomplete; not offline ready or accepted.

## Verified checkpoint

[CI 46347051000](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46347051000), commit `3751b5bb03a348538ca884317b0ee0a891e21515`, tree `814f0934af860593d55ed4a97844a60d3e273fe5`: 938 passed, zero failed/skipped/cancelled/todo; typecheck, capacity, packaging, artifact integrity and offline Worker dry-run passed. 73 groups, 72 atomic obligations, 157 cases, 176 unresolved tier entries, offlineComplete=false. No packaged Firefox or owner acceptance inferred.

## Completed phases and dependencies

C00–C13 recorded complete; retain existing implementation. Reopen C05/C06/C08/C09 obligations specifically for canonical atomic specification, context hygiene, independent mandatory cases and targeted CI; do not restart extraction. C14–C21 remain active. C15 depends on C14; C22 requires C15 and C16–C21. Existing C22 fixes retained, not phase closure. C23 then C24 require full exact-head qualification; C25 owner-controlled.

## Active checklist

- [ ] C14: exact original-scope recovery, migration/retired data readers, terminal key/transfer retention, quota/restart/writer fencing. Existing scoped export, stopped-stage/native recovery, Epoch fencing, checkpoint pin/retirement, orphan collection, pointer races, transfer receipts, and exact journal CAS tests retained. Audit remaining recovery-only namespaces and migration consumers; sealed ambiguous bytes must remain inaccessible. Write-only private publication/staging is unresolved: generic storage denies READ_SOURCE-less callers; implement exact admitted-operation staging/publication broker, never broaden source ACL.
- [ ] C15: prove reachability and recovery consumers before pruning duplicate Resource runtime, routes, adapters, transport/dependencies, obsolete permissions and scripts.
- [ ] C16: explicit Development consent and effective scoped readiness; restricted profiles, no implicit Grant elevation. Existing permission/capability and COMPUTE-only attachment/journal fixes retained; verify write-only and remaining combinations.
- [ ] C17–C18: independently authorized compositor acquisition/publication; exact bound preview/geometry, desktop/mobile, scaled/DPR/clipping/overlap and png/jpeg/webp. Synthetic capture service, image structure/transfer and actual SDK projection tests retained; packaged Firefox acquisition, codec and privacy evidence outstanding.
- [ ] C19: real packaged QuickJS Worker startup, immutable declared view, pinned modules, staged publication, budget/interrupt/cancel/revoke/restart and source-free computation. Existing real QuickJS synthetic controller and restricted journal tests retained; no browser qualification inferred.
- [ ] C20: preview revision/freshness, current diagnostics, syntax interface and unavailable/error semantics; qualify native/Firefox paths and remaining telemetry cases.
- [ ] C21: bounded event-driven delivery, default 5000/max 10000/zero immediate, deadline/cancel/race/restart/revocation and SQL measurement; retain SDK delivery and restart tests, independently review all required cases.
- [ ] C05/C06/C08/C09 corrections: compact SPEC with stable atomic obligations and exact limits, remove historical inventory and redundant normative context; retain temporary extraction until semantic preservation verified. Define mandatory cases independently of registered tests, enforce tier, selectors, skipped/missing results, exact clean source. Audit source/knowledge/tests/scripts/workflows for historical contamination; retain persistent identifiers and recovery data.
- [ ] C22: remaining retained behaviors including governed src fetch, native Save independent verification, receipts, storage/completion reserve, OAuth authorization-code 60s and capacity targets; no closure until prerequisites pass.
- [ ] C23/C24: complete strict exact-head offline checks, real isolated Firefox where available, final tree/artifact allowlist, remove temporary extraction/plan only after preservation review, concise handoff. C25 separately authorized.

## Current candidate and verification

Verified: CAP-001–004 decomposed, synthetic cases distinguished from real browser/owner gaps. Candidate (C14/OP-002/OP-005): classify privileged storage acknowledgement uncertainty as UNKNOWN/PARTIAL, not REJECTED/NONE; allow read-only compacted acknowledged ordinary journal metadata only under matching terminal proof. Added controller/SDK fault injection, batch stop/partial and compacted journal negative cases. Exact-head transition CI pending. OP-004 disconnect/deadline and image parity remain gaps.

## Blockers / deferred qualification

- Local checkout fails GitHub DNS; use connector Git objects and exact-head offline CI. No local test claim. No installed Firefox observed in local container.
- Actual packaged Firefox local fixture evidence required separately from synthetic unit/integration; real ChatGPT, Perchance, deployed Cloudflare and native Save acceptance require owner authorization. Keep pending, not passed.
- No merge, deployment, production/preview endpoint calls, real generator mutation, credential changes or live Grant changes.
- Atomic review covers selected SYS/AUTH/SCOPE/STORE/PERF/REL groups, FS-005, OP-004 and CAP-001–004; green transition CI does not establish complete obligations.

## Resume

Next action: audit WRITE_SOURCE-only private publication and historical recovery/retirement paths against SPEC (C14/C16), while independently hardening conformance and compressing canonical obligations; preserve exact wire fixture and protected identifiers. Verify current candidate CI; complete the operation-specific write-only staging/publication boundary before retirement. Project IMPLEMENTATION.md is available in the attached project file; follow its dependencies and the corrective directive. No phase exit claimed.
