# EX4 — pixel transport and conservative geometry admission (partial)

Branch: `feat/v03-firefox-extension-ex4` from EX3 staged head.

This is a **nonactivated, offline-only** capture admission scaffold, not a
working `capture_page_image`. The user's proven Firefox
`tabs.captureTab(tabId,{format:"png",scale:1,rect})` mechanism remains the
selected platform. No companion extension or Chromium Element Capture work.

`capture-geometry.ts` checks unique current `#outputIframeEl`, visibility,
full CSS rectangle within visible viewport, no transforms/scroll clipping,
opaque frame background and no intersecting visible sibling DOM elements.
It rejects `pointer-events:none` overlays by geometry instead of
`elementFromPoint`. It is side-effect free and does not access iframe code
or page secrets. Pre/post identical-rectangle and PreviewRevision checks
remain mandatory at the actual capture boundary.

`capture-png.ts` strictly validates a real `image/png` data URL, canonical
base64, complete CRC-checked PNG chunks, **mandatory trusted Firefox pixel
decode**, dimensions, 1 MiB cap and 1024px
default/2048px requested size, and returns scoped SHA-256/length and one
standard image block payload. Browser capture bytes cannot enter logs,
source files, backup or diagnostic output.

**Additional offline EX4 service:** `capture-service.ts` now issues the
actual **rect-only** `captureTab(tabId,{format:"png",scale:1,rect})` API call
through a testable narrow interface, with exact sender document/frame/tab
checks, application-provided authorization before and after the image,
Target/Binding/Grant/PreviewRevision equality, per-tab mutual exclusion,
deadline handling and no full-tab fallback. Timeout preserves the per-tab
fence until the underlying browser capture settles. Direct synthetic tests
check approved pixels, refused sender, revoked/rotated Epoch, moved frame
and hung capture. No live browser capture has been run by the coding agent.

**Not proven:** sibling DOM geometry does not establish all compositor
occlusion/transparent iframe pixels/closed shadow DOM. The new service is
not **wired into the extension background event page** or the existing
`capture_page_image` MCP tool, and its mandatory authorization callback
has no implemented live Grant/Binding/PreviewRevision verifier. Full
image transfer, external-client image rendering and owner browser proof
remain absent. Do not qualify EXT rows or OWNER-03 from
these offline parsers. Native Firefox owner test is required. No userscript
runtime behavior changes, Cloudflare budget unchanged.

## Existing MCP tool execution seam (new offline code)

`RuntimeTools` now injects an optional `PreviewCapturePort` into the
existing `DevelopmentPreview`; `main.ts` makes that a Firefox-specific
`BrowserPlatform.capture` capability. The **legacy userscript still rejects
capture**; no implicit activation occurs. The preview handler requires the
original `CAPTURE_PREVIEW` permission, current native SourceRevision and
verified matching PreviewRevision, optional requested revision, stable iframe
Epoch, new scoped `capture` segment authorization, and independent post-capture
SourceRevision/identity/PreviewRevision checks. Result is one standard image
block (existing gateway image-transfer code still needs integrated proof).

`capture-client.ts` maps those values to an exact bounded Firefox background
request, rejects resizing it cannot safely perform, and independently checks
message nonce, MIME, dimensions, byte length and SHA-256 before returning.
See [EX4 integration seam](EX4-INTEGRATION-SEAM.md).

**Still unqualified:** actual XPI content/background listener wiring, independent
browser-side fresh Grant verifier and dual-writer gate, broad browser privacy
negative cases, real visual proof, Worker image projection and owner approval.
