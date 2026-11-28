# EX4 — existing MCP preview path integration seam (offline)

The existing `RuntimeTools -> DevelopmentPreview.run` implementation now
accepts an optional, typed `PreviewCapturePort`. The Firefox platform's
capture client measures `#outputIframeEl` and prepares a strict
`CaptureRequest` for the previously staged background service.

The **legacy userscript remains fail-closed** (`UNSUPPORTED_INTERFACE`).
The extension platform must explicitly inject `capture` into
`startPerchMcpExtension`. Existing auto-start, Save, source adapter,
QuickJS and 19-tool catalog remain unchanged.

`DevelopmentPreview.run('capture_page_image')` requires:
- Current `CAPTURE_PREVIEW` permission and a registered extension port.
- Verified non-stale native SourceRevision equals PreviewRevision.
- Supplied `expectedPreviewRevision` (when present) equals the current
  native PreviewRevision; current iframe and document Epoch stable.
- Fresh backend segment permit `context.permit('capture',digest)` carrying
  exact Connector/Target/Grant/Binding/Epoch and Source/Preview revisions.
- Source/identity/frame/PreviewRevision unchanged after pixels return.
- One standard PNG MCP image block, bounded byte count, no file publication.

**Missing integration:** extension XPI content/background still ship the
inactive EX1 shell. There is no production background Grant callback,
fresh revalidation, actual connected capture, or user-visible image proof.
Do not qualify screenshot requirement S07-023/OWNER-03 or EXT rows. No
live tests, deployment, browser install, user data mutation or main merge.
