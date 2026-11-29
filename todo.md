# Current work

Phase: C12 and independently eligible C13 — operator console and public contract
Branch: consolidation

## Active checklist
- [ ] C13 isolate retained legacy tool definitions under legacy-tools.ts, remove unused alternate catalog exporter, explicitly name legacy adapter validators, fence new legacy operation admission at Workspace boundary when v2 execution is enabled (including pre-cutover Worker requests); verify legacy fixtures and actual 19-tool SDK wire. Recovery readers/terminal acknowledgements remain for C14/C15.
- [x] Sole-console removal passed exact-head [CI 46319031611](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46319031611): a2a3f478ee19683a9a68ef511b43f29aa2d179b7 / tree 7243dd4142d92bd0799597d9cb844c68c49e0a1a, 865 passed, 0 failed, 1 historical skip; all offline steps passed. XPI decreased 31,465 bytes; 124 unresolved, offlineComplete=false.
- [x] Exact-head [CI 46318510220](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46318510220) at 78be26a6a039ae175f69321b689226daecb96546 / tree e9661f38a93bdb14b8b5485fa85ba4711d1be5a3: 892 passed, 0 failed, 1 historical skip; all CI steps passed. 124 unresolved, offlineComplete=false.
- [x] C12 prior ported local recovery, Settings, Activity, guarded mutations, OAuth approvals, policy and compact tables passed exact-head [CI 46316111786](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46316111786) at a248c35a1ac747030db84244bb3c1c84c6ba1ff0 / tree 9d42a2841ae70aa1c8a4aa22139ba59535722114: 883 passed, 0 failed, 1 historical skip; all workflow steps passed. Conformance unresolved 124, offlineComplete=false.
- [x] C12 migrate Grant revocation integration to task-first console (active permanent Grant, explicit confirmation, lost POST response, terminal readback); verify exact-head CI. Terminal revoked Grant now explicitly states no further authorization, with no permanent-active qualifier.
- [x] C12 migrated actual local Worker journey and bundled 30-row rebind integration to v2 task-first console, including exact native proof, explicit assignment, stable endpoint and one clean rebind. CI 46318198173 proved v2 rejects legacy Resource authoring; replace obsolete CAS expectation with explicit UPGRADE_REQUIRED assertions; retain separate legacy recovery fixtures until C14. Bundled rebind and Grant revocation passed.
- [x] CI 46318198173: 885 passed, 1 failed, 1 historical skip; failure exclusively retired Resource API expectation (now corrected). Typecheck and new pairing/visibility/Recovery regressions passed. [Run](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46318198173).
- [x] CI 46317486454: 881 passed, 2 failed, 1 skip; corrected integration fixture to compare permission sets and use existing agent-detail route; rerun exact head.
- [x] C12 fence remote snapshots, asynchronous preflights and Recovery inspection by pairing instance and Workspace revision; distinguish unknown storage blockers and route v2 Holds to exact retained scope; verify new unit regressions.
- [x] C12 scoped automatic retirement, visibility invalidation, trusted keyboard events, TAB_BUSY Recovery routing and rollout truth; verify CI. Ported optional layout fixture to task-first console with 30/50-row desktop/mobile and local-only controls; real renderer not run.
- [x] C12 ported exact operation resolution, production closed-root event rejection, hostile label/endpoint, pagination, retained archives, settings export and bounded polling regressions. Local stop reports dispatched effect uncertainty; cached Activity evidence is exact-pairing and exact Workspace epoch/Binding only. Verify CI.
- [ ] C12 final current-console regression migration: exact Activity/Binding provenance, stale snapshot, TAB_BUSY, exact Hold acknowledgement, rollout outage, host rejection. Old offline-manager browser scripts superseded by current e2e/manager-layout.mjs and current tests; actual renderer remains unqualified. Verify exact head.
- [x] Remove duplicate manager runtime and CSS; retire legacy manager-only test fixture; preserve the recovery APIs and retained evidence exports.
- [ ] C13 historical public dispatch removal and exact 19-wire/SDK authorization regressions passed CI 46316111786; finish remaining contract consumer inventory, preserve legacy durable recovery fixtures for C14.
- [ ] C14 storage and retirement; subsequent phases per project IMPLEMENTATION.md.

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
Next action: verify final C12 fixture migration, then public-contract consumer inventory and C13; C14 preservation gates remain.
