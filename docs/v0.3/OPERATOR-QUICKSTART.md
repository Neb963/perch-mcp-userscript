# Firefox Perch MCP — usable v0.3 setup (single XPI)

This is the normal operator workflow. The old Violentmonkey/userscript interface, v1 Workspace assignments and v1 Agents are **retired**. Do not rotate or re-pair the gateway merely to activate v2. Preserve actual generator source: deleting the old **configuration** is not a source-file deletion.

## 1. Update both sides

1. After the verified PR is merged into `main`, confirm Cloudflare Git integration built the latest Worker; version `0.3.0` alone cannot prove the correct commit. The Worker deployment must include `DEVELOPMENT_CONTRACT_V2_ENABLED=true`, `DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED=true`, and `BINARY_PAYLOADS_ENABLED=true`. These flags are in `apps/gateway/wrangler.jsonc`; ensure Cloudflare's actual environment values match. `PROVIDER_WRITES_ENABLED=false` remains the conservative default, but explicitly authorized HAR-native Save actions have their own gate.
2. Download the matching build's `perch-mcp-firefox.xpi` from GitHub Actions and reload it in Firefox Developer Edition via `about:debugging#/runtime/this-firefox`. A temporary XPI does not upgrade itself when GitHub merges.
3. Disable the old Perch MCP userscript. The extension and old userscript must not run as simultaneous editors.
4. Open a Perchance generator in **Edit** mode, open Perch MCP. Existing pairing credentials should remain in extension-owned storage if the same installation/profile persisted. **Do not rotate BOOTSTRAP_SECRET or RECOVERY_SECRET** just for this update. If pairing is genuinely missing, diagnose it before resetting anything.

## 2. Remove the old management configuration

In **Settings → Delete previous configuration**, review the number of old Workspaces and Connectors, type **DELETE**, and choose **Delete old configuration**. This revokes their active Grants and removes their v1 Workspace/Connector records; it does **not** delete your generators, native drafts or source, nor does it pretend to purge sealed historical operation evidence. A pending/uncertain operation blocks deletion and must be reconciled from Recovery rather than overwritten.

The reset requires a fresh Registry revision and is idempotent. If the Registry changes while the panel is open, refresh and inspect again. The default update does **not** run a destructive reset automatically.

## 3. Start working

From **Home** or **Workspaces**: **Create Workspace**, then open **Connectors** and **Create Connector** (for example ChatGPT). Back under **Workspaces**, **Assign** the Workspace to the Connector, then **Link this editor** to create the exact verified Binding. The current generator is not silently replaced and the operation never performs Save. Choose **Connect** if necessary.

Under **Connectors**, choose **Copy MCP URL**, connect that URL in ChatGPT or another supported client, and approve the exact OAuth request in **Connectors**. Read generator source, edit an unsaved disposable draft, capture a preview screenshot, and explicitly Save with independent readback before using important projects.

You can **Delete Workspace** only after detaching its editor and unassigning its Connector. **Delete Connector** becomes available after all Workspace assignments are removed. These constraints protect existing authorized activity.

## 4. Diagnose problems

Use **Settings → Export debug report** or the Firefox extension's own **Copy debug report / Save JSON**. Record which action failed, the error code, whether the gateway says v2 is enabled, and the current XPI SHA. Never share tokens, bootstrap/recovery secrets, source contents or private screenshots.

If the screen says **Gateway needs the current v2 configuration**, the gateway is still deployed with old flags. Do not attempt new pairing or Workspace creation to fix that deployment issue.

The historical requirements ledger and older userscript documentation are retained only for research and future repository cleanup, not as steps in this installation.
