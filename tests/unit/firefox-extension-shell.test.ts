import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createFirefoxManifest, FIREFOX_EXTENSION_ID, EXTENSION_CANDIDATE_STATUS } from "../../apps/extension/src/manifest.js";

test("XPI shell declares stable identity, bounded matching and explicit capture privilege", () => {
  const manifest = createFirefoxManifest("0.3.0");
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.browser_specific_settings.gecko.id, FIREFOX_EXTENSION_ID);
  // Firefox 153 exposes documentId on extension messaging for frame/document fencing.
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "153.0");
  assert.deepEqual(manifest.background, { scripts: ["background.js"], persistent: false });
  assert.equal(manifest.content_scripts[0]?.all_frames, false);
  assert.equal(manifest.content_scripts[0]?.run_at, "document_start");
  assert.deepEqual(manifest.content_scripts[0]?.matches, ["https://perchance.org/*"]);
  assert.ok(manifest.permissions.includes("<all_urls>"));
  assert.equal(manifest.options_ui.page, "manager.html");
  assert.throws(() => createFirefoxManifest("0.3.0-beta"), /numeric/);
});

test("XPI requires verified owner gate and isolated content RPC", () => {
  const manifest = createFirefoxManifest("0.3.0");
  const background = readFileSync("apps/extension/src/background.ts", "utf8");
  const content = readFileSync("apps/extension/src/content.ts", "utf8");
  const manager = readFileSync("apps/extension/manager.html", "utf8");
  assert.equal(EXTENSION_CANDIDATE_STATUS, "XPI_OWNER_GATED_OFFLINE_CANDIDATE");
  assert.doesNotMatch(background + content, /eval\s*\(|GM_setValue|GatewayTransport/);
  assert.match(content, /BOOT_CHANNEL/);
  assert.match(background, /installPrivilegedExtensionServices/);
  assert.match(manager, /<h2 id="activation-heading">Activate the extension<\/h2>/i);
  assert.match(manager, /Workspaces and Connectors.*Perchance editor.*Open your generator in Edit mode/is);
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version,"153.0");
  assert.deepEqual(manifest.web_accessible_resources,["compute-worker.js"]);
  assert.match(manifest.content_security_policy,/wasm-unsafe-eval/);
  assert.doesNotMatch(manifest.content_security_policy,/blob:|(?<!wasm-)unsafe-eval/);
  assert.match(manager, /fresh installation identity/i);
  assert.match(manager, /ack-legacy/);
  assert.match(manager, /activate extension/i);
});
