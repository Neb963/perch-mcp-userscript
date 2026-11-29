import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { unzipSync } from "fflate";
import { Miniflare } from "miniflare";
import { developmentToolDefinitions } from "../packages/contracts/src/development-v2.js";
const bytes = await readFile("dist/perch-mcp-candidate.zip"),
  files = unzipSync(bytes);
const checksums = new TextDecoder().decode(files["SHA256SUMS.txt"]);
let checked = 0;
const manifestPaths = new Set<string>();
for (const line of checksums.trim().split("\n")) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
  assert.ok(match);
  assert.ok(!manifestPaths.has(match[2]!));
  manifestPaths.add(match[2]!);
  const contents = files[match[2]!];
  assert.ok(contents, `Archive manifest path missing:${match[2]}`);
  assert.equal(createHash("sha256").update(contents).digest("hex"), match[1]);
  checked++;
}
assert.deepEqual([...manifestPaths].sort(), Object.keys(files).filter(p => p !== "SHA256SUMS.txt").sort());
for (const line of (await readFile("dist/DOWNLOAD-SHA256SUMS.txt","utf8")).trim().split("\n")) {
  const match=/^([a-f0-9]{64})  ([A-Za-z0-9_.-]+)$/.exec(line);
  assert.ok(match,"Invalid external download checksum entry");
  assert.equal(createHash("sha256").update(await readFile("dist/"+match[2])).digest("hex"),match[1]);
}
const cloud = unzipSync(files["perch-mcp-cloudflare.zip"]!);
for (const [path, contents] of Object.entries(cloud)) assert.deepEqual(contents, files["cloudflare/" + path]);
const release = JSON.parse(new TextDecoder().decode(files["RELEASE.json"]));
const firefoxXpi = files["perch-mcp-firefox.xpi"];
assert.ok(firefoxXpi, "Missing Firefox EX1 package");
assert.deepEqual(firefoxXpi, new Uint8Array(await readFile("dist/perch-mcp-firefox.xpi")));
const extensionFiles = unzipSync(firefoxXpi);
assert.deepEqual(Object.keys(extensionFiles).sort(),
  ["background.js", "compute-worker.js", "content.js", "manager.html", "manager.js", "manifest.json"]);
for (const [path, contents] of Object.entries(extensionFiles))
  assert.deepEqual(contents, files["firefox/" + path]);
const extensionManifest = JSON.parse(new TextDecoder().decode(extensionFiles["manifest.json"]!));
assert.equal(extensionManifest.manifest_version, 2);
assert.equal(extensionManifest.version, release.version);
assert.equal(extensionManifest.browser_specific_settings.gecko.id, "perch-mcp@neb963.local");
assert.deepEqual(extensionManifest.background,
  { scripts: ["background.js"], persistent: false });
assert.ok(extensionManifest.permissions.includes("<all_urls>"));
assert.deepEqual(extensionManifest.content_scripts[0].matches, ["https://perchance.org/*"]);
assert.equal(extensionManifest.content_scripts[0].all_frames, false);
assert.equal(extensionManifest.options_ui.page, "manager.html");
assert.deepEqual(release.firefoxExtension, {
  id: "perch-mcp@neb963.local",
  status: "XPI_OWNER_GATED_OFFLINE_CANDIDATE",
  operatorAccepted: false,
});
assert.match(new TextDecoder().decode(extensionFiles["manager.html"]!), /<h2 id="activation-heading">Activate the extension<\/h2>/i);
assert.match(new TextDecoder().decode(extensionFiles["background.js"]!), /installPrivilegedExtensionServices/);
assert.ok(new TextDecoder().decode(extensionFiles["content.js"]!).includes(release.sourceCommit));
assert.ok(new TextDecoder().decode(extensionFiles["manager.js"]!).includes(release.sourceCommit));
assert.ok(extensionManifest.web_accessible_resources.includes("compute-worker.js"));
assert.match(extensionManifest.content_security_policy, /wasm-unsafe-eval/);
assert.doesNotMatch(extensionManifest.content_security_policy, /blob:|unsafe-eval(?!')/);
assert.equal(new TextDecoder().decode(extensionFiles["content.js"]!).includes("GM_getValue"),true);
assert.match(new TextDecoder().decode(extensionFiles["content.js"]!), /PERCH_EXTENSION_BOOTSTRAP_V1/);
if (process.env.PERCH_REQUIRE_CLEAN_ARTIFACT === "1") assert.equal(release.sourceDirty, false);
assert.deepEqual(files["perch-mcp.user.js"], files["perch-mcp.user.txt"]);
const knowledge = unzipSync(files["perch-agent-knowledge.zip"]!);
const knowledgeManifest = JSON.parse(new TextDecoder().decode(knowledge["manifest.json"]));
assert.equal(knowledgeManifest.contractVersion,2);
assert.equal(knowledgeManifest.sourceTree,release.sourceTree);
assert.equal(knowledgeManifest.packageVersion,release.version);
assert.equal(knowledgeManifest.entries.length,Object.keys(knowledge).length-1);
for (const item of knowledgeManifest.entries) {
  const bytes = knowledge[item.path]!;
  assert.ok(bytes);
  assert.equal(bytes.length,item.bytes);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),item.sha256);
  assert.deepEqual(bytes,files["perch-agent-knowledge/"+item.path]);
}
assert.deepEqual(JSON.parse(new TextDecoder().decode(knowledge["tool-schemas.json"])).tools,
  JSON.parse(JSON.stringify(developmentToolDefinitions)));
assert.ok(
  new TextDecoder()
    .decode(files["perch-mcp.user.js"])
    .startsWith("// ==UserScript=="),
);
assert.ok(files["cloudflare/worker.mjs"]);
assert.ok(files["docs/RELEASE_VERIFICATION.md"]);
assert.ok(files["OPERATOR-ACCEPTANCE.md"]);
assert.ok(files["perch-mcp-source.zip"]);
assert.match(release.sourceCommit, /^[0-9a-f]{40}$/);
assert.equal(release.version, release.workerVersion);
assert.deepEqual(cloud["OPERATOR-ACCEPTANCE.md"], files["OPERATOR-ACCEPTANCE.md"]);
assert.ok(
  !Object.keys(files).some(
    (p) => p.includes("node_modules/") || p.endsWith("/.dev.vars"),
  ),
);
const config = JSON.parse(
  new TextDecoder().decode(cloud["wrangler.json"]),
);
assert.deepEqual(config.migrations[0].new_sqlite_classes, [
  "Registry",
  "Workspace",
]);
assert.equal(config.vars.PROVIDER_WRITES_ENABLED, "false");
const extracted = await mkdtemp(join(tmpdir(), "perch-packaged-worker-"));
const scriptPath = join(extracted, "worker.mjs");
await writeFile(scriptPath, cloud["worker.mjs"]!);
const mf = new Miniflare({
  cf: false,
  outboundService: () => { throw new Error("OFFLINE_FIXTURE_NETWORK_DENIED"); },
  modules: true,
  scriptPath,
  modulesRoot: dirname(scriptPath),
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
  kvNamespaces: ["OAUTH_KV"],
  durableObjects: {
    REGISTRY: { className: "Registry", useSQLite: true },
    WORKSPACES: { className: "Workspace", useSQLite: true },
  },
  bindings: {
    BOOTSTRAP_SECRET: "artifact-verification-".padEnd(64, "x"),
    ISSUER_URL: "https://artifact.test",
  },
});
try {
  const response = await mf.dispatchFetch("https://artifact.test/health");
  assert.equal(response.status, 200);
  const health = (await response.json()) as {
    schemaVersion: number;
    protocolVersions: string[];
    automaticRetirementSupported?: boolean;
    sourceCommit?:string;
    sourceCommitOrigin?:string;
    xpiStorageDiagnosticsVersion?:number;
  };
  assert.equal(health.schemaVersion, 1);
  assert.equal(health.sourceCommit,release.sourceCommit,"Packaged Worker must identify its exact source commit");
  assert.equal(health.sourceCommitOrigin,"EMBEDDED");
  assert.equal(health.xpiStorageDiagnosticsVersion,2);
  assert.equal(health.automaticRetirementSupported,true,
    "Packaged Worker must implement no-confirmation automatic legacy cleanup");
  assert.ok(health.protocolVersions.includes("2026-07-28"));
  assert.deepEqual(health.protocolVersions, release.protocolVersions,
    "Release protocol manifest must exactly match packaged Worker health");
} finally {
  await mf.dispose();
  await rm(extracted, { recursive: true, force: true });
}
console.log(
  JSON.stringify({
    verifiedFiles: checked,
    txtMirrorIdentical: true,
    nestedCloudArchiveIdentical: true,
    sourceTree: release.sourceTree,
    sourceDirty: release.sourceDirty,
    bundledWorkerHealth: "PASS",
    candidateSha256: createHash("sha256").update(bytes).digest("hex"),
  }),
);
