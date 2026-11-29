# Firefox Perch MCP — usable v0.3 setup (single XPI)

This is the normal operator workflow. The old Violentmonkey/userscript interface, v1 Workspace assignments and v1 Agents are **retired**. Do not rotate or re-pair the gateway merely to activate v2. Preserve actual generator source: deleting the old **configuration** is not a source-file deletion.

## 1. Update both sides

1. After the verified PR is merged into `main`, confirm Cloudflare Git integration built the latest Worker; version `0.3.0` alone cannot prove the correct commit. The Worker deployment must include `DEVELOPMENT_CONTRACT_V2_ENABLED=true`, `DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED=true`, and `BINARY_PAYLOADS_ENABLED=true`. These flags are in `apps/gateway/wrangler.jsonc`; ensure Cloudflare's actual environment values match. `PROVIDER_WRITES_ENABLED=false` remains the conservative default, but explicitly authorized HAR-native Save actions have their own gate.
2. Download the matching build's `perch-mcp-firefox.xpi` from GitHub Actions and reload it in Firefox Developer Edition via `about:debugging#/runtime/this-firefox`. A temporary XPI does not upgrade itself when GitHub merges.
3. Disable the old Perch MCP userscript. The extension and old userscript must not run as simultaneous editors.
4. Open a Perchance generator in **Edit** mode, open Perch MCP. Existing pairing credentials should remain in extension-owned storage if the same installation/profile persisted. **Do not rotate BOOTSTRAP_SECRET or RECOVERY_SECRET** just for this update. If pairing is genuinely missing, diagnose it before resetting anything.

## 2. Old configuration is removed automatically

Once the browser is paired and the deployed Gateway advertises
`automaticRetirementSupported: true`, the operator console calls
`POST /api/v1/admin/legacy/reset` automatically when v1 records exist.
No `DELETE` entry, acknowledgement, manual reconciliation, or confirmation
is required. The operation uses a stable idempotency key and a current
Registry revision. It revokes old Grants and removes obsolete Workspace/Agent
configuration, not Perchance generator source, native drafts or pairing credentials.

An uncertain, already-dispatched old native effect can still have occurred.
The Registry may retain inaccessible historical Durable Object bytes and sealed
recovery evidence; the automatic cleanup is not proof of physical erasure
across storage domains. New v2 Workspace/Connector management proceeds even
if cleanup fails. A concise diagnostic in Settings explains any remaining
failure; refresh safely retries with the original idempotency key for the
same Registry revision.

Do not attempt to fix a failed legacy cleanup by re-pairing or rotating secrets.
The Worker must be deployed with the matching automatic-cleanup contract.


## 3. Start working

From **Home** or **Workspaces**: **Create Workspace**, then open **Connectors** and **Create Connector** (for example ChatGPT). Back under **Workspaces**, **Assign** the Workspace to the Connector, then **Link this editor** to create the exact verified Binding. The current generator is not silently replaced and the operation never performs Save. Choose **Connect** if necessary.

Under **Connectors**, choose **Copy MCP URL**, connect that URL in ChatGPT or another supported client, and approve the exact OAuth request in **Connectors**. Read generator source, edit an unsaved disposable draft, capture a preview screenshot, and explicitly Save with independent readback before using important projects.

You can **Delete Workspace** only after detaching its editor and unassigning its Connector. **Delete Connector** becomes available after all Workspace assignments are removed. These constraints protect existing authorized activity.

## 4. Diagnose problems

Use **Settings → Export debug report** or the Firefox extension's own **Copy debug report / Save JSON**. Record which action failed, the error code, whether the gateway says v2 is enabled, and the current XPI SHA. Never share tokens, bootstrap/recovery secrets, source contents or private screenshots.

If the screen says **Gateway needs the current v2 configuration**, the gateway is still deployed with old flags. Do not attempt new pairing or Workspace creation to fix that deployment issue.

The historical requirements ledger and older userscript documentation are retained only for research and future repository cleanup, not as steps in this installation.
