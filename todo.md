# Current work

Branch: `consolidation` — [draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
Status: incomplete; neither offline ready nor accepted.

## Phase status

C00–C13 recorded complete, except reopened atomic specification and hygiene/verification obligations in C05/C06/C08/C09. C14, C16–C21 active; C15 requires C14. Retain existing C22 work without closure; C22 requires C15 and C16–C21. C23 then C24 require exact-head qualification. C25 owner-controlled.

## Verification

Last green transition [CI 46350371159](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350371159): `6e0362bd0a92e740594cbdd4e514331ed42eb35e`, tree `62497eb93745b3e2f48baf9ad098da464d4b4375`. 942 passed, no failures/skips/cancellations/todo; typecheck, capacity, package integrity and Worker dry-run passed. Not strict conformance: 175 unresolved tier entries.

Previous candidate `df54d89bf738e41821b2943ed222167cf5c4f324`, [CI 46350533719](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46350533719): 942 pass, one fail (SDK HTTP disconnect observer remained registered); typecheck passed, subsequent capacity/build not executed. Current candidate preserves the original ingress AbortSignal across OAuth wrapping and instruments ingress/Workspace signal observation in the synthetic fixture. Original disconnect assertion unchanged. Exact-head [CI 46351201136](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46351201136): typecheck passed, 942 pass/1 fail, neither ingress nor Workspace signal aborted. Capacity/build not executed. Next candidate uses real loopback HTTP instead of dispatchFetch for disconnect and rejects misplaced/malformed atomic obligations, duplicate tiers and ungrouped normative text; exact-head CI pending.

## Active checklist

- [ ] C14/C16: implement exact admitted-operation private staging/publication for WRITE_SOURCE-only without widening READ_SOURCE ACL. Audit original-scope recovery, migration readers, terminal retention, quota/restart/writer fencing and restricted profiles. Preserve sealed ambiguous bytes.
- [ ] C15: after C14, prove recovery/build consumers and prune duplicate Resource runtime, routes, adapters, dependencies and obsolete transport paths.
- [ ] C16: finish scoped readiness/explicit Development consent and restricted permissions; preserve existing Grants.
- [ ] C17–C18: qualify privileged acquisition/publication and bound geometry in packaged Firefox (desktop/mobile/scaling/DPR/clipping/overlap), PNG/JPEG/WebP, integrity and standard MCP delivery. Synthetic bytes are not actual pixels.
- [ ] C19: packaged QuickJS Worker, declared access/modules, staged writes, resource exhaustion, interruption/revocation/restart; source-free COMPUTE and no extra source ACL.
- [ ] C20: preview freshness/state/diagnostics, syntax unavailable/error branches and native/Firefox paths.
- [ ] C21: resolve SDK HTTP disconnect observer leak; verify loopback HTTP abort propagation; if ingress observes abort but Workspace does not, implement narrowly scoped observer cancellation. Verify wait bounds, deadline, cancellation, restart, authorization and cost.
- [ ] C05/C06/C08/C09: compact SPEC preserving all obligations/limits; independent mandatory atomic cases and tiers; exact clean-tree runner evidence; repository/package hygiene, broader targeted CI with fail-closed scope. Retain temporary extraction until semantic review.
- [ ] C22: remaining governed src fetch, native Save verification, receipts, completion reserve, OAuth code 60s and capacity targets. No closure before prerequisites.
- [ ] C23/C24: strict exact-head offline qualification, isolated Firefox, final tree/package audit, temporary extraction/plan removal and final evidence.

## Blockers and boundaries

- Local checkout unavailable (GitHub DNS); no local test claim. Use connector Git objects and offline PR CI. Packaged Firefox not locally available; qualify via isolated fixture or explicitly defer.
- Real ChatGPT/Perchance/Cloudflare and native Save acceptance are owner-only. No merge, deploy, production/preview calls, real generator mutation, credentials or Grant changes.
- Atomic review partial; no conformance or release-readiness claim until all mandatory cases pass at their required tiers.

## Resume

C14/C16 candidate adds a fixed privileged start/chunk/abort path tied to the exact running Operation, Grant, admitted argument digest and Binding/Epoch; preserves generic READ_SOURCE ACL and uses the existing transfer state machine. Unit case includes foreign-Grant denial and post-write revocation preserving uncertain bytes; SDK/controller fixture adds write-only start/chunk/abort and denied commit. Prior loopback CI 46351865352: 942 pass/1 fail, neither signal observed abort. No completion claim.

Read exact HEAD/CI; verify loopback abort fixture and conformance structure regressions. Independently implement C14/C16 write-only publication broker with exact permit/scope fencing, then continue dependency-eligible work. Do not restart consolidation. Follow project IMPLEMENTATION.md and corrective directive.
