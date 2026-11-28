# EX1 — offline Firefox XPI packaging shell

Source target: `feat/v03-firefox-extension-ex1`, based on remediation
commit `9b5e0104a936bfc169879a592c7da9ed4dec6098`.
This is a **reversible EX1 package milestone only**. It does not qualify
EXT-001 or any other runtime EXT requirement, S07-023, OWNER-01..04 or SQL.

## Bounded implementation

- MV2 Firefox event page, top-frame-only content script, static manager entry,
  stable `perch-mcp@neb963.local` ID and explicit `<all_urls>` privilege.
- No screenshot API handler, credentials, native page bridge, network
  transport, Workspace assignment or provider write in this shell.
- An inactive indicator prevents operator confusion. Legacy userscript and
  Cloudflare Worker builds are unchanged and remain the only existing runtime.
- Reproducible XPI generated from pinned source by existing build workflow;
  archive entries and independent external SHA256 manifest are verified.
- The broad browser permission is **not** an application-level Grant. Do not
  load this into an owner profile as a replacement for Violentmonkey.

## Offline verification

`npm run typecheck && npm test && npm run build && npm run verify:artifacts`.
The exact-head GitHub workflow also measures native/legacy SQL and runs a
nondeploying Wrangler dry-run. Results must be recorded after CI, not guessed.

## Next highest-value step

EX2/EX3: adapt the **shared existing** TypeScript controller to a Firefox
content-script platform with extension-owned durable identity, journal/hold
recovery, and explicit GM-to-extension migration or fresh pairing. Reject
simultaneous Violentmonkey and extension writers before any execution.
EX4 then integrates bound actual-pixel capture and standard MCP image result.
