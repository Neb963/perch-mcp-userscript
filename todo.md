# Current work

Phase: C13 verification and C14 — public contract and storage authority
Branch: consolidation

## Active checklist
- [x] C13 legacy admission fence, current SDK path and fresh scope proof: exact-head CI 46320418419 passed, including independent pre/post proof and duplicate-document regression tests.
- [ ] C14: deny ambiguous Workspace-only legacy key access and metadata at privileged broker; preserve bytes; independently test raw requests before/after reassignment. Hide scoped signing-key names in broker enumeration. Verify next CI.
- [ ] C14: privileged options-page offline exact-scope export (no lease); per-record and whole archive digest, readback, signing-key redaction; CI and shipped Firefox message-size qualification pending.
- [ ] C14: exact historical Epoch supersession fence via privileged atomic insert-only path; no normal historical mutation, no overwrite or delete. CI and IDB strict durability verification pending.
- [ ] C14: inventory persisted namespaces, original-scope offline recovery for ambiguous/retired bytes, legacy claim/dispatch fences, migration/retained Hold/receipt readers, quota/restart. Editor historical recovery still uses current-scope broker; stopped/no-lease acknowledgement requires narrow authority. Epoch fence metadata now has a separate insert-only path. Ambiguous raw Workspace-only bytes remain sealed without original provenance. Measure fresh-proof traffic and optimize only within authorized segments.
- [ ] C16: explicit Development profile selection without consent/default expansion; generation-fenced heartbeat observations; conservative scoped capability state (DENIED/OFFLINE/TEMPORARY_FAILURE/UNQUALIFIED), corrected capture descriptor and reviewed fixture. Verify CI; operation/browser qualification evidence and full readiness projection remain open.
- [ ] C17–C21 independent phases after listed dependencies; C17–C19 priority before optimization.
- [ ] C22–C24 remaining conformance, exact-head qualification and handoff; C25 owner-only.

## Completed phases
C13: normal historical MCP dispatch removed, current schema and explicit Target retained; Workspace admission fence blocks new legacy work with v2 enabled. [CI 46320418419](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46320418419) at ca499aca003ac720058ede011f35766f810a4a55 / tree 562af22e6e584c4c390c7b439fb2c77dea148624: 871 pass, 0 fail, 1 historical skip; all offline steps pass. Fresh independent pre/post storage proofs, pairing and document/Epoch fences pass current synthetic tests; proof cost and historical operator recovery still C14/C22. 124 unresolved conformance cases; offlineComplete=false.
C12: sole task-first console, explicit recovery and maintenance, scope and pairing-instance fences, bounded automatic retirement, exact operation and Grant readback, trusted events, compact tables, local-only stop/export and current browser harness. Removed alternate editor manager/CSS, old fixture and obsolete browser scripts. Exact-head [CI 46319421199](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46319421199) at 7ca13e9db576f4398164654e0dd32b263897bb6b / tree 262672f5705d078aea45460597eb8b5d01b92c89: 870 pass, 0 fail, 1 historical skip, all offline steps pass. Browser renderer not run; conformance 124 unresolved, offlineComplete=false. Earlier fixture failures corrected, no live calls.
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
- C14/C22: fresh authorization implemented and synthetic tests pass; measure proof cost and preserve exact original-scope offline recovery. Qualify 60s authorization-code lifetime against pinned SDK during C22; do not silently adopt a weaker bound.
- Real Firefox/ChatGPT/Perchance and deployment checks owner-only. No production or preview calls, merge, deploy, live mutations or credential changes.
- Retain quota/completion reserve, UI/cache and transport/cost obligations. retain accepted png/jpeg/webp formats (current capture implementation PNG only, qualify others or explicit owner narrowing); F12.01 requires governed src fetch, current scratch-only schema is a conformance defect. Preserve corrected homogeneous POST items; validate schema correction independently. C16 consent profile and C21 wait are implementation gates.

## Resume
Next action: verify combined storage/profile changes in CI; finish historical acknowledgement authority, retained legacy routes and real scoped capability qualification. No physical deletion.
