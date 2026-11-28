# Perch MCP v0.3 — personal-use execution map (2026-11-28)

**Purpose:** Make the existing single Firefox XPI + compatible Cloudflare MCP gateway practically usable by its owner. This is a short implementation/checklist handoff, **not** a replacement security specification or a release-certification program. Historical atomic requirements and audits remain archived in place until a separately requested cleanup. This plan does **not** change the security, data-integrity or consent contracts.

## Exact inspected checkpoint

- Integration branch: `repair/v0.3-conformance`, draft PR #25 at `8d26bb5cd0d72daa1100736e85cf802e233091b7`, [CI 46177418239](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46177418239) SUCCESS.
- In-flight independently owned security work: draft PR #36 `fix/v03-background-scope-authorization`, source `ee2a8d49f9812fbdc6918dd6c80769dcb7ee5086`, [CI 46183710736](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46183710736) SUCCESS. **Do not overwrite PR #36's storage/authority changes.** The present debug-export branch is based on that head and can target PR #36 for a conflict-free review; verify moving refs before integration.
- Existing XPI: Firefox MV2, Gecko `perch-mcp@neb963.local`, Firefox >=153; inactive by default, signed/unsigned installation controlled by operator. Shared 19-tool MCP controller, background state/capture service, IndexedDB, recovery, and in-editor manager exist. Standalone `captureTab({rect})` pixels were observed by the owner, but full MCP screenshot/Save/OAuth real-client behavior remains untested.
- Native SQL ordinary five-stage benchmark: 180 reads / 44 writes (legacy 244/74); theoretical 120/40 target is **advisory for this personal-use iteration** unless real quota/latency is obstructive. Do not weaken auth, receipts or durable Holds to meet it.

## What actually needs work

| Priority | User-visible outcome | Existing code / known gap | Completion check |
|---|---|---|---|
| P0 | No foreign Connector/Workspace access or lost generator edits | PR #36 storage authorization + runtime guards | Merge CI-verified scoped policy, negative isolation, no implicit replay; preserve recovery |
| P1 | Copy actionable diagnostics when the extension doesn't even start | In-editor manager has safe `buildDiagnosticReport`; extension options manager has only status/pairing/recovery | Add offline-safe **Copy / Save debug report** to options, allowlisted, no tokens/source/URLs/installation IDs, works while inactive |
| P0 | Avoid Cloudflare amplification from local IndexedDB | PR #36 checks gateway scope before **and after** each scoped key operation. [CI 46183710736](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46183710736) measures **9 SQL reads per scope request**, i.e. up to **18 additional reads and two Worker requests per local get/set/delete/list** | Measure actual boot/edit storage workload; batch or amortize scope validation while explicitly preserving documented isolation and revocation semantics. Do not merge PR #36 merely because tests pass. |
| P1 | Install XPI, connect and edit a disposable generator | XPI/controller/capture/Save paths built; real Firefox/Perchance/ChatGPT unverified. **An already-paired gateway rejects a fresh bootstrap (`BOOTSTRAP_CONSUMED`); dashboard recovery rotates credentials, pauses and unbinds Workspaces** | Operator selects a compatible isolated unpaired test gateway or an explicitly planned migration/recovery; no automatic reset. Then test read/edit, preview, screenshot, explicit Save and restart and share sanitized debug. |
| P1 | Packaging and one-file handoff | Existing `npm run build` and `verify:artifacts` produce XPI/Worker and manifests | Offline CI passes exact source; supply `perch-mcp-firefox.xpi`, compatible Worker artifact and 1-page startup checklist |
| P2 | Cloudflare stays inside free capacity | Local 180/44 rows per operation; previous optimization efforts risked security | Check real request volume and quotas; only optimize a measured bottleneck, preserve idempotency/ACL |
| Later | Simplify repo documentation and historical 1,337-row governance | Conflicting historical status banners remain | **Defer** until requested; preserve records and source provenance |

## Practical owner workflow

1. **Agent:** complete code fixes, automated tests, packaging and redacted diagnostics; do not request operator approval for harmless offline code/test changes.
2. **Owner:** install XPI in disposable Firefox Developer Edition profile, check permissions and pause the legacy userscript. Use a disposable generator and backup, fresh-pair to the intended compatible gateway.
3. **Owner:** after separately confirming compatible and deliberately enabled gateway authority (and without replaying an already-consumed bootstrap), exercise read, edit, unsaved preview, viewport/screenshot, Save/readback, two Workspaces/Connectors and reconnect. After each failure, copy the in-page diagnostics and the extension options report. Do not paste tokens or source.
4. **Agent:** reproduce issue using redacted evidence, fix exact cause, add a regression test, rebuild XPI, repeat. Keep a concise issue/fix note.
5. Deploy or change production Cloudflare, live native generator data, browser credentials, or schema **only with explicit operator authorization**. Do not silently merge PR #25 into main.

## Diagnostics contract

- **Options-level report** is locally produced even before pairing/activation. It contains only public extension version, coarse browser version, activation mode/revision, boolean pairing approval, bounded recovery aggregate counts and code-only failure stage/code. No raw exception string, exact gateway URL, user-agent, Workspace/Connector IDs, installation identity, raw key, image or source content.
- **In-editor diagnostics** remain the richer existing source for OAuth, gateway, transport and preview problems. The options report does not invent those fields or contact Cloudflare.
- Clipboard failure must leave selectable report text and an independent JSON download path. Error states may never perform Save, credential refresh, extension activation or gateway request just to collect diagnostics.

## Stop conditions and next branch

This debug feature must stay isolated from PR #36's state broker and gateway security changes. After a passing exact-head offline verification, merge the debug PR into the current integration lineage when PR #36 is settled. Package the updated XPI, then hand off the owner test path. **No production endpoint tests or installation performed by coding agents.**
