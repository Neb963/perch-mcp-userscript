# Current work

Phase: C01 — Authority, identities, lifecycle
Branch: consolidation

## Active checklist
- [x] Read AGENTS owner decisions, Firefox/remediation authority, OAuth lifetime, unified spec §§1–2, and all 156 S01/S02 register rows. Drafted 19 SYS/ID/AUTH/SCOPE clauses and mapped each of those rows plus 17 direct authority locators in `.consolidation/extraction.tsv`. First slice.
- [x] Extract selected A01–A03/A05–A09/A17/A26/A28/A30 and F10/F15/F16/F21/OAUTH/CLEAN-INSTALL/OWNER-02 atomic rows: 193 additional unique mapped locators. Added explicit OAuth fault, PKCE, rotation, revocation, retention, lease lifecycle, clean setup and owner acceptance rules; no new authority cutover.
- [x] Read selected original protocol, Connector, client, extension migration/first-run and §8–13 clauses; added 45 scoped locators and AUTH-008/SCOPE-007, explicit envelope ceiling and lease/Stop protections. Confirmed current source cache and callback suppression as evidence, not independent product authority. Map has 411 unique locators; all destinations exist in 24 draft clauses.
- [x] Extracted C01 slice of legacy DESIGN/setup and primary §§0–2 at direct clause granularity, plus missing F04.08/F18.04/F03.01/F03.03/F23.01 and connector recovery evidence. Preserved secret entropy, exact OAuth redirect/PKCE/registration and one-use pairing, provisional fork identity, installation lease proof and historical local recovery. Map: 467 unique locators, 24 existing destination clauses; structural checks pass.
- [ ] Continue C01: verify exact approval/cardinality and credential limits against effective source (current observed active Grant budget 1,000 is evidence only); reconcile the local-only 1s storage proof vs §2.2 no cross-request cache and historical sealed callback recovery vs later replay suppression. Review remaining cross-domain rows for C01, especially UI cached approvals/identity and advisory transport tickets (defer domain-specific detailed requirements to C04); complete forward/inverse C01 review before C02.
- [ ] Check forward/inverse coverage for C01, especially revocation, restart and concurrent Binding. Do not cut over authority before C05.

## Completed phases
C00 — baseline reproduced by GitHub tree identity. Main `b3b7877cd7f961fcfc44245f8602961e045acc47`, tree `8f6a849998ef3a8454bd1a10b72abac15c8e20a1`; PR #45 tested source `3f607bfb074c08c0d2186e41b02cfcc3dcf9e650` has identical tree. Public repo, 438 files / 127 Markdown / 139 docs / 92 verification files. Full inventory and observed 19 descriptor digests in [.consolidation/baseline.json](.consolidation/baseline.json).
[Offline CI 46292688782](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46292688782): locked install, typecheck, 895 pass / 0 fail / 1 skip (F16 historical idle credential expiry/suspension), capacity measurement, inventory, build, artifact hashes, Worker dry-run passed. This is baseline evidence, not final conformance. The prior skip must be dispositioned under current OAuth authority. Owner confirmed full ChatGPT connector works per IMPLEMENTATION.md; no new live evidence.

## Baseline protected identities
- Firefox manifest source `apps/extension/src/manifest.ts`: Gecko ID `perch-mcp@neb963.local`, minimum Firefox 153.0, MV2, event background, static compute-worker.js. Gateway origin `https://perch-mcp-userscript.peterconemannn.workers.dev`; preserve issuer/audience/redirect identity, not just version.
- `apps/gateway/wrangler.jsonc`: Registry and Workspace classes; REGISTRY, WORKSPACES, OAUTH_KV bindings; SQLite migration tag v1. V2 assignment/execution and binary payloads enabled, storage prepare, push/admission budget/provider writes disabled. Do not mutate deployment flags.
- Preserve scoped `perch:binding-v2:...:epoch:...` and compatibility aliases, separate pairing transition receipt authority, current native drafts, Grants, Holds and all durable storage identifiers. Full storage reader/writer inventory belongs to C14.
- `packages/contracts/src/development-v2.ts` is current executable contract; fetch_url uses homogeneous GET array 1–8 or homogeneous singleton POST array 1–1. Preserve actual SDK wire.
- Reproducible commands: Node 22, `npm ci --no-fund`, `npm run check` (typecheck, test, build, verify:artifacts); existing PR workflow also runs synthetic capacity, requirement inventory and Wrangler dry-run. Existing PR path filters omit docs-only changes; exact-head evidence will be required at later qualification.

## Blockers / deferred acceptance
- Local GitHub DNS unavailable; use connector Git objects and exact-head offline CI, no local execution claim. Baseline CI tree equals main; docs-only checkpoint does not trigger current PR CI.
- Real Firefox/ChatGPT/Perchance and deployment checks remain owner-only; no production or preview calls, merge, deploy, live mutations or credential changes.
- C01 unresolved: local storage proof reuse and OAuth callback recovery (mapped UNRESOLVED; do not relax current safety). Capture format/availability, compute/consent, delivery, cost and historical obligation conflicts are to be resolved in C01–C05, not guessed from existing code.

## Resume
Next action: C01 exact bounds, callback/storage proof authority conflicts and forward/inverse review; draft SPEC is explicitly noncanonical pending C05. Keep all historical sources until cutover. Draft [PR #46](https://github.com/Neb963/perch-mcp-userscript/pull/46). IMPLEMENTATION.md is supplied in the project, not permanent product authority. Branch checkpoint is the remote source of truth.
