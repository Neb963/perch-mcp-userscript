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

**Not proven:** sibling DOM geometry does not establish all compositor
occlusion/transparent iframe pixels/closed shadow DOM. The background
`captureTab` call, sender document binding, fresh Grant/Target/Binding/Epoch
permit, original PreviewRevision, pre/post recheck, image chunks and MCP
projection are still absent. Do not qualify EXT rows or OWNER-03 from
these offline parsers. Native Firefox owner test is required. No userscript
runtime behavior changes, Cloudflare budget unchanged.
