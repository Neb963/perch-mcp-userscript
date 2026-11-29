# Current work

Phase: C05 — canonical authority audit and cutover
Branch: consolidation

## Active checklist
- [ ] Read SPEC as a whole, verify numerical bounds, exact executable contract and current conflict/supersession decisions.
- [ ] Verify source-document completeness, all 1,337 actual register IDs and inverse authority; ensure no unresolved product scope change silently disappears.
- [ ] Produce stable AGENTS, concise README and CI guidance; mark canonical authority explicitly in draft PR before C06–C09.

## Completed phases
C00: baseline main b3b7877cd7f961fcfc44245f8602961e045acc47 / tree 8f6a849998ef3a8454bd1a10b72abac15c8e20a1; [CI 46292688782](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46292688782) 895 passed, 0 failed, 1 historical F16 expiry skip. Baseline inventory and descriptor digests in .consolidation/baseline.json; not exact-head qualification.
C01: 24 SYS/ID/AUTH/SCOPE clauses; 479 unique temporary map entries, all destinations valid; 156 S01/S02 rows, 37 selected acceptance rows and 139 selected audit rows covered; each clause has retained authority. Callback replay removed by security corrections 1be83d6/b1b1401; retain fresh explicit authorization and internal commit readback. Enforce fresh scope proof per independent storage request under §2.2, not existing 1s cache. Retain configured active Grant default 1000 and unexpired approval cap 100 as bounded implementation defaults; no permission expansion. Historical F16 idle-expiry requirement superseded by perpetual consent; verify current behavior instead.

C02: MCP/OP/FS drafted; all 267 S03–S05 source rows and inverse clauses validated. Original key, unknown effects, bounded delivery, exact SDK correction, native byte/path/guard and publication recovery retained. Runtime not changed.

C03: COMPUTE/PREVIEW/CAP/FETCH/SAVE drafted; 90 S06–S07 rows accounted for, historical native/source/image contracts reconciled. Corrected v2 deadline/aggregate fetch limits, module pin and committed image hydration boundaries. Capture formats and src retrieval remain implementation gates.

C04: STORE/UI/PERF/OBS/REL drafted, all 1,337 current/historical register requirement IDs accounted for (450+287+211+389), older storage/migration/UI/setup/owner/optimization obligations extracted. Exact physical 64 MiB/4096-key, migration step/receipt and pre-index failure bounds, optional transport and quotas preserved; 73 clauses remain draft pending C05.

## Baseline protected identities
- Firefox manifest source `apps/extension/src/manifest.ts`: Gecko ID `perch-mcp@neb963.local`, minimum Firefox 153.0, MV2, event background, static compute-worker.js. Gateway origin `https://perch-mcp-userscript.peterconemannn.workers.dev`; preserve issuer/audience/redirect identity, not just version.
- `apps/gateway/wrangler.jsonc`: Registry and Workspace classes; REGISTRY, WORKSPACES, OAUTH_KV bindings; SQLite migration tag v1. V2 assignment/execution and binary payloads enabled, storage prepare, push/admission budget/provider writes disabled. Do not mutate deployment flags.
- Preserve scoped `perch:binding-v2:...:epoch:...` and compatibility aliases, separate pairing transition receipt authority, current native drafts, Grants, Holds and all durable storage identifiers. Full storage reader/writer inventory belongs to C14.
- `packages/contracts/src/development-v2.ts` is current executable contract; fetch_url uses homogeneous GET array 1–8 or homogeneous singleton POST array 1–1. Preserve actual SDK wire.
- Reproducible commands: Node 22, `npm ci --no-fund`, `npm run check` (typecheck, test, build, verify:artifacts); existing PR workflow also runs synthetic capacity, requirement inventory and Wrangler dry-run. Existing PR path filters omit docs-only changes; exact-head evidence will be required at later qualification.

## Blockers / deferred acceptance
- Local checkout/execution unavailable per C00; connector Git objects and exact-head offline CI. Docs-only changes do not trigger current PR CI.
- C14/C22: replace cross-request storage proof cache with fresh authorization; preserve original-scope offline recovery, revise cache-specific tests and measure cost. Qualify 60s authorization-code lifetime against pinned SDK during C22; do not silently adopt a weaker bound.
- Real Firefox/ChatGPT/Perchance and deployment checks owner-only. No production or preview calls, merge, deploy, live mutations or credential changes.
- C04: extract quota/completion reserve, full UI/cache and transport/cost obligations (including A28 and remaining F/UI rows); no relaxation of those requirements. C03/C05: retain accepted png/jpeg/webp formats (current capture implementation PNG only, qualify others or explicit owner narrowing); F12.01 requires governed src fetch, current scratch-only schema is a conformance defect. Preserve corrected homogeneous POST items; validate schema correction independently. C16 consent profile and C21 wait are implementation gates.

## Resume
Next action: C05 whole-SPEC audit, numeric/schema and conflict checks; retain baseline documents until authority review complete. 73 draft clauses, 1700 temporary locators. No runtime changes. [Draft PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46).
