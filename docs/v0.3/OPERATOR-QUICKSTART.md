# Firefox Perch MCP — usable v0.3 setup (single XPI)

This is the normal operator workflow. The old Violentmonkey/userscript interface, v1 Workspace assignments and v1 Agents are **retired**. Do not rotate or re-pair the gateway merely to activate v2. Preserve actual generator source: deleting the old **configuration** is not a source-file deletion.

## 1. Update both sides

1. After the verified PR is merged into `main`, confirm Cloudflare Git integration built the latest Worker; version `0.3.0` alone cannot prove the correct commit. The Worker deployment must include `DEVELOPMENT_CONTRACT_V2_ENABLED=true`, `DEVELOPMENT_CONTRACT_V2_EXECUTION_ENABLED=true`, and `BINARY_PAYLOADS_ENABLED=true`. These flags are in `apps/gateway/wrangler.jsonc`; ensure Cloudflare's actual environment values match. `PROVIDER_WRITES_ENABLED=false` remains the conservative default, but explicitly authorized HAR-native Save actions have their own gate.
2. Download the matching build's `perch-mcp-firefox.xpi` from GitHub Actions and reload it in Firefox Developer Edition via `about:debugging#/runtime/this-firefox`. A temporary XPI does not upgrade itself when GitHub merges.
3. Disable the old Perch MCP userscript. The extension and old userscript must not run as simultaneous editors.
4. Open a Perchance generator in **Edit** mode, open Perch MCP. Existing pairing credentials should remain in extension-owned storage if the same installation/profile persisted. **Do not rotate BOOTSTRAP_SECRET or RECOVERY_SECRET** just for this update. If pairing is genuinely missing, diagnose it before resetting anything.

## If the gateway is already paired but Firefox lost its credentials

This condition is distinct from a second active browser: `BOOTSTRAP_CONSUMED`
means the Registry already accepted initial pairing, while the new XPI has no
saved credentials. Uninstalling the extension does not remove Registry pairing.

1. In Cloudflare Worker settings, add or rotate the encrypted `RECOVERY_SECRET`
   secret to **a fresh value of 43–256 characters** with at least 32 bytes of
   cryptographic randomness before encoding. Deploy that secret. Never paste
   the value into the Perchance page, GitHub, support chats, or diagnostics.
   This recovery secret can be consumed only once; change it again if it was
   already used for successful recovery.
2. Open a Perchance editor in Edit mode, then Perch MCP → Settings. Set the
   exact HTTPS gateway origin. Select **Recover existing gateway**, not Pair
   new gateway. Enter the rotated `RECOVERY_SECRET` in Firefox's native
   credential prompt. Cancel leaves existing pairing unchanged.
3. Recovery replaces the server-side management/execution credentials with
   credentials for this extension installation. It revokes previous Grants and
   leases, increments the credential epoch, and pauses all Workspaces.
4. Perch MCP displays **Approve this gateway in Firefox** until the independently
   verified local pairing is approved. Select **Open Firefox pairing setup**.
   The trusted extension Setup page automatically inspects the pairing. Review
   its exact gateway origin and choose **Approve pairing** once. Return to the
   editor. This is required after each pairing rotation; it does not require a
   new secret, recovery, or manually navigating Firefox Preferences.
5. In Perch MCP Settings, select **Resume gateway**. Resume the intended
   Workspaces individually, re-link the intended editor, and reauthorize MCP
   clients. Existing OAuth Grants cannot be reused.
   
If the recover request responds `AUTH_REQUIRED`, the supplied
`RECOVERY_SECRET` did not match the deployed Worker secret (or is missing).
If `RECOVERY_CONSUMED`, rotate to a new secret and deploy it before retrying.
A lost HTTP response is ambiguous: check pairing state before another recovery
attempt. Do not rotate bootstrap credentials or replay native writes to fix
this error.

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

### Already paired, but Workspace linking is blocked

Do not recover again when authenticated Registry requests succeed. Use the
explicit Firefox pairing approval action if the broker requires it. A
successful OAuth token exchange alone is not evidence of a connected editor:
Home exposes the MCP URL after the intended Binding has a verified editor
lease. If linking fails, export the current report, which includes the
independent local pairing approval result and attach failure stage.

### ChatGPT approval succeeds but connection cannot be confirmed

Do not rotate credentials again if pairing approval and management calls succeed. OAuth approval/token exchange are distinct from MCP initialize/tools/list and the editor lease. Use **Resume and connect** or **Resume and link editor** for a paused intended Workspace. The extended diagnostic export includes the exact build, manual attachment phase, redacted storage failure category, and bounded MCP lifecycle HTTP outcomes. HTTP acceptance alone does not prove client discovery. Configure ChatGPT with **OAuth**, not mixed authentication, and the current exact Connector URL; tool calls remain authenticated.

### Wire-level client connection diagnostics

A successful OAuth redirect or HTTP 200 is not proof of client acceptance. The exported OAuth audit now distinguishes token endpoint OAuth errors, missing/rejected bearer headers, actual JSON-RPC success/error envelopes, initialized protocol revision, and tool count. Stateless authenticated GET/DELETE return 405 because no session or independent event stream exists. The static discovery schema uses concrete root object properties for alternative-shaped tools; canonical runtime validation still enforces all mode-specific restrictions. If the client has opened or reported an error, start a new authorization instead of replaying the same one-time callback. Do not share raw callback URLs, access tokens or browser network captures containing credentials.

The approved callback is issued at most once. A repeated completion request returns a terminal status page without the code or a callback link, even if token exchange has not started. The authorization form CSP permits only the exact SDK-validated callback origin in addition to the gateway itself. If the first redirect is lost, start a fresh client authorization; never replay the previous callback. This trades same-handle redirect recovery for avoiding SDK revocation on code replay.

### Diagnostic catalog isolation (report 10)
If OAuth, server/discover and tools/list succeed but the client rejects connection, use Connectors → Manage Connector → Diagnostic catalog. Keep the same Connector URL and OAuth pairing. Compare Full (19 tools) with Minimal (only workspace_status), then Without batch (18). Refresh the client after each change, recording its exact outcome and the redacted MCP_TOOLS_1/18/19 event. A successful minimal result isolates catalog-dependent acceptance; a failed minimal result does not prove catalog failure. Restore Full after the experiment. The setting affects advertised tools only, not permissions or execution. Do not change it with pending approvals. Firefox lease verification failures distinguish fetch, HTTP and invalid proof responses; export diagnostics from the actual Edit page after a failed Connect.

### Worker provenance and privileged lease proof (report 12)

The health response reports the Worker deployment version ID automatically on Cloudflare and the embedded checkout SHA for packaged Worker builds. For source-based Workers Builds, include the build-provided SHA in the deployment command if exact source reporting is required: `npx wrangler deploy --config apps/gateway/wrangler.jsonc --var "PERCH_BUILD_COMMIT:$WORKERS_CI_COMMIT_SHA"` (adjust config path to the configured root). A deployment variable is operator-supplied evidence, not an embedded artifact attestation. If no SHA is available, the diagnostic explicitly reports UNKNOWN; correlate the version ID with the Cloudflare deployment history. Never infer Worker commit from the XPI.

A failed independent XPI storage proof now reports its fixed error code, HTTP status, elapsed duration, and optional trace ID. The storage-scope POST accepts Firefox opaque or extension origins only with a bearer credential; no other route gains that exception. No raw response or credential is exported. If ChatGPT still rejects a successful OAuth/modern discovery exchange, the existing Full/Without batch/Minimal experiment is the next external-client test, not a reason to reset the gateway.
