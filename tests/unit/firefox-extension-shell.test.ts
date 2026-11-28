import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createFirefoxManifest, FIREFOX_EXTENSION_ID, EX1_STATUS } from "../../apps/extension/src/manifest.js";

test("EX1 XPI shell declares stable identity, bounded matching and explicit capture privilege", () => {
  const manifest = createFirefoxManifest("0.3.0");
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.browser_specific_settings.gecko.id, FIREFOX_EXTENSION_ID);
  // Firefox 153 exposes documentId on extension messaging, required by EX3.
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "153.0");
  assert.deepEqual(manifest.background, { scripts: ["background.js"], persistent: false });
  assert.equal(manifest.content_scripts[0]?.all_frames, false);
  assert.equal(manifest.content_scripts[0]?.run_at, "document_start");
  assert.deepEqual(manifest.content_scripts[0]?.matches, ["https://perchance.org/*"]);
  assert.ok(manifest.permissions.includes("<all_urls>"));
  assert.equal(manifest.options_ui.page, "manager.html");
  assert.throws(() => createFirefoxManifest("0.3.0-beta"), /numeric/);
});

test("EX1 shell cannot activate writes, browser capture or privileged page RPC", () => {
  const background = readFileSync("apps/extension/src/background.ts", "utf8");
  const content = readFileSync("apps/extension/src/content.ts", "utf8");
  const manager = readFileSync("apps/extension/manager.html", "utf8");
  assert.equal(EX1_STATUS, "INACTIVE_EX1_PACKAGING_ONLY");
  assert.doesNotMatch(background + content, /captureTab\s*\(|eval\s*\(|wrappedJSObject|GM_setValue|GatewayTransport/);
  assert.match(content, /sender\.id !== browser\.runtime\.id/);
  assert.match(manager, /Inactive \(EX1\)/);
  assert.match(manager, /fresh installation identity/i);
  assert.match(manager, /ack-legacy/);
  assert.match(manager, /activate extension/i);
});
