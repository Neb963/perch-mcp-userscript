# Perch MCP — first Firefox XPI use and debug loop

**For the owner, not an automatic deploy script.** This guide applies to the single Firefox XPI from a **verified matching source commit**, not the old userscript or standalone capture probe. No browser session, Cloudflare state, existing Workspace, credential or generator has been changed by authoring these instructions.

## Get the right build

1. Use a successful `Verify Perch MCP userscript` workflow run at the **exact chosen XPI + Worker source SHA**. Download its `perch-mcp-userscript-tested` artifact and inspect `dist/perch-mcp-firefox.xpi`, `dist/RELEASE.json` and checksums. The old artifact name is historical; it **does** package an XPI. Alternatively, run `npm ci && npm run build && npm run verify:artifacts` on a clean clone of that same reviewed commit.
2. Before attempting MCP pairing, confirm that the **Cloudflare gateway actually deployed** is compatible with this XPI and supports/has deliberately enabled the v0.3 development-contract routing. Building an XPI or seeing successful offline CI **does not deploy or enable the gateway**. Preserve the existing Worker/DO/KV identity; do not automatically deploy or reset it just to pass a smoke test.
3. Use a disposable Firefox Developer Edition profile and generator for the first test. Back up the draft and retain old userscript recovery evidence. Disable the existing Perch MCP Violentmonkey userscript, and do not allow two writers into the same Workspace.

## Install and activate the XPI

1. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and select `perch-mcp-firefox.xpi`. Temporary installs unload at browser restart. The XPI requests broad tab capture permission `<all_urls>` because Firefox requires it for agent-initiated region capture. This is a browser permission, not permission for every MCP operation.
2. Click the Perch MCP toolbar button to open its **extension options**. Refresh the status. It starts inactive. Confirm the three acknowledgements only after disabling the old userscript and reviewing unsettled operations; choose **Activate extension**. It does not automatically import Violentmonkey credentials or local data.
3. Open a disposable Perchance editor. Its in-page Perch MCP manager handles Gateway pairing, Workspaces, Connectors and Activity. Once paired, return to the extension options page and **Inspect current pairing**; explicitly approve the shown exact HTTPS gateway only after checking it.
4. **Existing paired Worker caveat:** The Gateway one-time `/api/v1/admin/pair` bootstrap cannot be reused (`BOOTSTRAP_CONSUMED`). Its credential-recovery path requires a new `RECOVERY_SECRET` and **rotates credentials, pauses the Registry and unbinds existing Workspaces**. It is not a harmless reconnect. Do not attempt recovery until you deliberately choose this migration/rollback impact. An isolated unpaired compatible test Worker avoids this during first exploration, but requires its own authorized setup. An explicit owner decision is still needed before changing the existing deployment.

## Minimal smoke test — stop at the first failed step

- Confirm XPI activation, exact installed extension version and compatible Gateway health; no automatic new lease is allowed while the gateway is incompatible.
- Create/attach an independent disposable Workspace, select its Target, approve OAuth in the intended client, inspect that the 19 development tools are present; verify foreign Workspace/Connector requests deny.
- Read existing PJS/HTML/source without modifying it. Stage a trivial edit and verify exact staged readback, unsaved preview and viewport behavior.
- Call `capture_page_image`; verify it returns the **current preview iframe pixels only**, never the surrounding editor. Record actual image dimensions/scale; do not assume logical viewport size equals PNG pixel dimensions.
- Explicitly Save the disposable draft once, verify independent saved readback; never retry an uncertain Save under a new operation key. Close/reload and verify the same Workspace, recovery and rights.
- Repeat with a second Connector/Workspace only after the first is stable. Review Cloudflare usage after meaningful real tests rather than optimizing theoretical per-operation counts.

## When anything fails

1. In the **extension options** page click **Copy debug report** or **Save JSON**. It works offline or before pairing and contains only allowlisted version/status/approval/recovery counters and coded errors. If clipboard access fails, select the visible JSON or use Save.
2. In the **in-page Perch MCP manager**, use its existing **Copy diagnostics** for OAuth, Gateway, browser lease, source and preview operation outcomes. This is more detailed; it excludes raw source and credentials by design, but review files yourself before sending.
3. Include: the action you clicked, expected vs observed behavior, the error code, these two redacted reports when available, exact XPI SHA/Firefox version, and whether the compatible Worker was deployed. **Do not paste credentials, bootstrap/recovery secrets, private generator source, screenshots containing private content, or full browser logs.**
4. The coding agent should reproduce the specific failure with offline fixtures, fix it, add a bounded regression test, run exact-head verification and supply a new XPI. Iterate. No formal 1,337-row qualification pass is necessary to begin personal use.

## Pause and rollback

- Pause the extension through the options page and confirm the controller stopped. Retain all local Holds and prior pending effects.
- Do not reactivate the old userscript against the same active Lease until the current extension writer is verified stopped. Do not delete either local storage during debugging.
- Reverting browser bytes does **not** revert Cloudflare Durable Object/KV state. Keep backend migration and deployment under explicit operator control.
