# Current work

Phase: C12 and independently eligible C13 — operator console and public contract
Branch: consolidation

## Active checklist
- [ ] C12: retained local recovery, exact scope inspection, evidence/checkpoint export, pin and guarded Hold acknowledgement ported to task-first console; verify offline and selection-change tests on exact-head CI.
- [ ] C12: local source backup and guarded restore, quarantine/stage and explicit private import, read-only native probe, retained draft export, exact allowlist and private Workspace evidence ported; verify CI.
- [x] C12: offline recovery/local maintenance and per-attempt revocation consent passed complete [CI 46314128069](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46314128069) at 7f66e244f05b197e87ca62c65197b0b998a89427. Prior failed CI 46313778407 corrected two fixture expectations (offline Recovery pane and busy-state synchronization).
- [ ] C12: added Settings origin-only import/local disconnect, checkpoint restore with current Binding authority, Activity tab/paging/redacted export, operator-only Legacy archive and local attachments. Verify exact-head tests.
- [ ] C12: guard remote writes at submission against exact active view/scope and verified snapshot; cancel undispatched transition receipt if preflight invalidated; trusted Enter and launcher/refresh actions; stale preflight regression. CI 46314863937: typecheck passed, 879 passed/1 failed/1 skip; corrected stale actionable form during Connector/Activity refresh. Verify exact-head CI.
- [ ] C12: bounded visible approval polling, independent Grant availability, exact approval fields/expiry and current identity gate, canonical Connector endpoint, explicit Grant revocation with verified readback; migrated actual OAuth UI integration fixture to task-first v2. CI 46315453932: 879 passed/1 failed/1 skip, OAuth UI integration passed; neutral first-load wording restored. Verify CI.
- [ ] C12: explicit Workspace policy and Connector ceiling editors (restricted default retained, Development profile in C16); exact clean/dirty link, transfer, pending receipt guard and verified revision provenance. Added targeted transfer cancellation/exact identity and restricted permission creation regressions. Verify CI.
- [ ] C12: semantic compact Workspace/Connector tables, local filter/sort/page/expand and keyboard section navigation, regression verifies no Gateway calls. Verify exact-head CI; real Firefox row geometry owner check remains.
- [ ] C12: migrate remaining legacy manager fixture consumers before removal.
- [x] C13 checkpoint: eliminate mutable diagnostic discovery subsets from v2 gateway, Registry edit route and operator UI; retain diagnostic observation of actual unexpected wire counts; reject stale profile writes and compare modern/legacy wire to 19-tool fixture.
- [x] C13 fixed catalog checkpoint [CI 46311250930](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46311250930) at 17c98a6a429160a3e53038ee17d67426409df7f9 passed all offline steps.
- [ ] C13 candidate: removed historical public MCP server and tool/resource dispatch; exact original Grant check precedes UPGRADE_REQUIRED. Ported actual SDK ingress/cost/quota fixtures to v2, retain legacy durable queue/image cases as internal historical fixtures, test retired and targetless calls plus malformed modern envelopes. CI 46314367708: typecheck passed; 876 passed/1 failed/1 skip. Corrected remaining native full-ingress fixture to authorize v2 exact Target; retain native SQL, receipt expiry/restart and duplicate-reply assertions. CI 46314863937 confirms the corrected native ingress test passed; unrelated C12 navigation regression failed. Internal legacy admission/resource storage remains for C14 migration/recovery inventory.
- [ ] C12 one task-first console; C14 storage and retirement; later phases remain as specified in project IMPLEMENTATION.md.

## Completed phases
C00: baseline main b3b7877cd7f961fcfc44245f8602961e045acc47 / tree 8f6a849998ef3a8454bd1a10b72abac15c8e20a1; [CI 46292688782](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46292688782) 895 passed, 0 failed, 1 historical F16 expiry skip. Baseline inventory and descriptor digests in .consolidation/baseline.json; not exact-head qualification.
C01: 24 SYS/ID/AUTH/SCOPE clauses; 479 unique temporary map entries, all destinations valid; 156 S01/S02 rows, 37 selected acceptance rows and 139 selected audit rows covered; each clause has retained authority. Callback replay removed by security corrections 1be83d6/b1b1401; retain fresh explicit authorization and internal commit readback. Enforce fresh scope proof per independent storage request under §2.2, not existing 1s cache. Retain configured active Grant default 1000 and unexpired approval cap 100 as bounded implementation defaults; no permission expansion. Historical F16 idle-expiry requirement superseded by perpetual consent; verify current behavior instead.

C02: MCP/OP/FS drafted; all 267 S03–S05 source rows and inverse clauses validated. Original key, unknown effects, bounded delivery, exact SDK correction, native byte/path/guard and publication recovery retained. Runtime not changed.

C03: COMPUTE/PREVIEW/CAP/FETCH/SAVE drafted; 90 S06–S07 rows accounted for, historical native/source/image contracts reconciled. Corrected v2 deadline/aggregate fetch limits, module pin and committed image hydration boundaries. Capture formats and src retrieval remain implementation gates.

C04: STORE/UI/PERF/OBS/REL drafted, all 1,337 current/historical register requirement IDs accounted for (450+287+211+389), older storage/migration/UI/setup/owner/optimization obligations extracted. Exact physical 64 MiB/4096-key, migration step/receipt and pre-index failure bounds, optional transport and quotas preserved; 73 clauses extracted.

C05: SPEC.md adopted as sole normative prose. All 1,337 original register IDs and 1,708 mapped locators accounted for; exact structured schema review retains runtime refinements and corrected POST singleton array. Resolved v2 50 versus legacy 1000 Workspace defaults; real Firefox qualification and 60s code lifetime remain gates, not passing claims. AGENTS, README and CI guidance aligned. Baseline sources retained temporarily for coordinated consumer cutover; no runtime change.

C06–C08: transition CI [46310167967](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46310167967) at 4c12d8bcfb40d88f9af96837c67ed43d84ee1ecb passed typecheck, 873 tests (0 failed, 1 historical skip), synthetic capacity, package build, artifact checks and Worker dry-run. Conformance report: 73 clauses, 67 cases, 124 unresolved, offlineComplete=false. Obsolete normal documentation removed in C09 candidate; verify new head before completing C09.

C09: removed 141 superseded documentation files, checked current links, kept temporary extraction for final review; exact-head [CI 46310503150](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46310503150) at e9e47b49b74d310ff93be0a7d28e46d7252625e6 passed all offline workflow steps. No full qualification claim.

C11: extension-only startup and isolated platform, page wrapper, local pairing, storage lease, static worker and capture port; removed standalone GM bootstrap/storage fallback; synthetic startup/reconnect/notification and native probe tests. [CI 46312200014](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46312200014) at 5a32c6181c61da09c7ce14a645ea13012280a47e / tree 02d2e8b13841f2c28e4c6ff9ebd192e64c953a66 passed all offline steps after fixture timer teardown and closed-console status correction.

C10: 35 runtime source files relocated to apps/extension/src; old editor manager renamed to avoid options manager collision; [CI 46310835014](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46310835014) passed all offline steps at 234a6d51a3428260c9a34bf402500d071ad12c02. No public schema changes.

## Baseline protected identities
- Firefox manifest source `apps/extension/src/manifest.ts`: Gecko ID `perch-mcp@neb963.local`, minimum Firefox 153.0, MV2, event background, static compute-worker.js. Gateway origin `https://perch-mcp-userscript.peterconemannn.workers.dev`; preserve issuer/audience/redirect identity, not just version.
- `apps/gateway/wrangler.jsonc`: Registry and Workspace classes; REGISTRY, WORKSPACES, OAUTH_KV bindings; SQLite migration tag v1. V2 assignment/execution and binary payloads enabled, storage prepare, push/admission budget/provider writes disabled. Do not mutate deployment flags.
- Preserve scoped `perch:binding-v2:...:epoch:...` and compatibility aliases, separate pairing transition receipt authority, current native drafts, Grants, Holds and all durable storage identifiers. Full storage reader/writer inventory belongs to C14.
- `packages/contracts/src/development-v2.ts` is current executable contract; fetch_url uses homogeneous GET array 1–8 or homogeneous singleton POST array 1–1. Preserve actual SDK wire.
- Reproducible commands: Node 22, `npm ci --no-fund`, `npm run check` (typecheck, test, build, verify:artifacts); PR workflow also runs synthetic capacity, conformance evidence reporting and Wrangler dry-run, including documentation-only changes.

## Blockers / deferred acceptance
- Local checkout/execution unavailable per C00; connector Git objects and exact-head offline CI. Current PR CI includes documentation-only changes.
- C14/C22: replace cross-request storage proof cache with fresh authorization; preserve original-scope offline recovery, revise cache-specific tests and measure cost. Qualify 60s authorization-code lifetime against pinned SDK during C22; do not silently adopt a weaker bound.
- Real Firefox/ChatGPT/Perchance and deployment checks owner-only. No production or preview calls, merge, deploy, live mutations or credential changes.
- Retain quota/completion reserve, UI/cache and transport/cost obligations. retain accepted png/jpeg/webp formats (current capture implementation PNG only, qualify others or explicit owner narrowing); F12.01 requires governed src fetch, current scratch-only schema is a conformance defect. Preserve corrected homogeneous POST items; validate schema correction independently. C16 consent profile and C21 wait are implementation gates.

## Resume
Next action: verify navigation fix against exact-head CI; finish C12 approval polling, Grant controls, reassignment, permission editing, accessibility and legacy manager fixture migration. C13 public retirement tests passed within CI 46314863937; exact-head overall verification remains pending.
