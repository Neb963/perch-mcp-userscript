# Perch MCP v0.3 — personal-use execution map (2026-11-28)

**Purpose:** Make the existing single Firefox XPI + compatible Cloudflare MCP gateway practically usable by its owner. This is a short implementation/checklist handoff, **not** a replacement security specification or a release-certification program. Historical atomic requirements and audits remain archived in place until a separately requested cleanup. This plan does **not** change the security, data-integrity or consent contracts.

## Exact inspected checkpoint

- Integration branch: `repair/v0.3-conformance`, draft PR #25 at `8d26bb5cd0d72daa1100736e85cf802e233091b7`, [CI 46177418239](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46177418239) SUCCESS.
- Current integration checkpoint: PR #36 now contains its original independently scoped storage ACL, merged [PR #38](https://github.com/Neb963/perch-mcp-userscript/pull/38) bounded one-second singleflight remote refresh ([CI 46194818768](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46194818768): 833 pass/0 fail/1 skip), and merged [PR #37](https://github.com/Neb963/perch-mcp-userscript/pull/37) offline safe diagnostics ([CI 46193645880](https://github.com/Neb963/perch-mcp-userscript/actions/runs/46193645880): 832 pass/0 fail/1 skip). Combined exact-head CI and parent PR #25 integration must be separately verified. No production account actions were taken.
- Existing XPI: Firefox MV2, Gecko `perch-mcp@neb963.local`, Firefox >=153; inactive by default, signed/unsigned installation controlled by operator. Shared 19-tool MCP controller, background state/capture service, IndexedDB, recovery, and in-editor manager exist. Standalone `captureTab({rect})` pixels were observed by the owner, but full MCP screenshot/Save/OAuth real-client behavior remains untested.
- Native SQL ordinary five-stage benchmark: 180 reads / 44 writes (legacy 244/74); theoretical 120/40 target is **advisory for this personal-use iteration** unless real quota/latency is obstructive. Do not weaken auth, receipts or durable Holds to meet it.

## What actually needs work

| Priority | User-visible outcome | Existing code / known gap | Completion check |
|---|---|---|---|
| Done offline | No foreign Connector/Workspace access or lost generator edits | PR #36 storage broker independently resolves current Registry scope; tests cover negative access, stale epoch and recovery | Keep regression tests; qualify with owner runtime use. No remote data purge, automatic replay or provider Save |
| Done offline | Copy actionable diagnostics when the extension doesn't even start | XPI options has **Copy debug report / Save JSON** with allowlisted state, even while inactive or offline | Operator confirms Firefox clipboard/download works; in-page manager remains source for OAuth and preview details |
| Done offline / measure live | Avoid Cloudflare amplification from local IndexedDB | Baseline **9 SQL rows per remote proof** and two proofs per local key operation. PR #38 reuses trusted background scope for at most **one monotonic second**, coalesces simultaneous refresh and revalidates local pairing on every access. Unit test proves 60 actual broker reads caused **one** remote proof inside the window | Remote revocation of **local storage** may be observed up to 1 second late; MCP/provider effects keep fresh authorization. Inspect real request counts/quota after installation |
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
