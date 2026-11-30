import assert from "node:assert/strict";
import { readFile, writeFile, mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { unzipSync } from "fflate";
import { Miniflare } from "miniflare";
const sha256 = (bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
const decode = (bytes:Uint8Array)=>new TextDecoder().decode(bytes);
const packageNames = ["perch-agent-knowledge.zip","perch-mcp-cloudflare.zip","perch-mcp-firefox.xpi"];
assert.deepEqual((await readdir("dist")).sort(),["RELEASE.json","SHA256SUMS.txt","perch-agent-knowledge",...packageNames].sort());
const release=JSON.parse(await readFile("dist/RELEASE.json","utf8"));
assert.equal(release.sourceCommit,execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim());
assert.equal(release.sourceTree,execFileSync("git",["rev-parse","HEAD^{tree}"],{encoding:"utf8"}).trim());
assert.equal(release.version,JSON.parse(await readFile("package.json","utf8")).version);
assert.equal(release.version,release.workerVersion);
assert.equal(release.contractVersion,2);
assert.equal(release.specSha256,sha256(await readFile("SPEC.md")));
assert.equal(release.wireFixtureSha256,sha256(await readFile("tests/fixtures/mcp-wire-v2.json")));
if(process.env.PERCH_REQUIRE_CLEAN_ARTIFACT==="1")assert.equal(release.sourceDirty,false);
assert.deepEqual(release.firefoxExtension,{id:"perch-mcp@neb963.local",operatorAccepted:false});
assert.deepEqual(release.artifacts.map((a:{path:string})=>a.path).sort(),packageNames);
for(const a of release.artifacts){const bytes=await readFile("dist/"+a.path);assert.equal(a.bytes,bytes.length);assert.equal(a.sha256,sha256(bytes));}
async function collect(path:string,prefix=""):Promise<string[]>{
  const files:string[]=[];
  for(const e of await readdir(path,{withFileTypes:true})){
    const name=prefix+e.name;
    if(e.isDirectory())files.push(...await collect(path+"/"+e.name,name+"/"));
    else{assert.ok(e.isFile());files.push(name);}
  }return files;
}
const checked=new Set<string>();
for(const line of (await readFile("dist/SHA256SUMS.txt","utf8")).trim().split("\n")){
  const match=/^([a-f0-9]{64})  ([A-Za-z0-9_.\/-]+)$/.exec(line);
  assert.ok(match);
  const name=match[2]!;
  assert.ok(!checked.has(name)&&!name.startsWith("/")&&!name.split("/").includes(".."));
  checked.add(name);
  assert.equal(sha256(await readFile("dist/"+name)),match[1]);
}
assert.deepEqual([...checked].sort(),(await collect("dist")).filter(x=>x!=="SHA256SUMS.txt").sort());
function archivePaths(files:Record<string,Uint8Array>,required:string[],licenses=false){
  for(const name of Object.keys(files)){
    assert.ok(!name.startsWith("/")&&!name.split("/").includes("..")&&!name.includes("\\"));
    assert.ok(required.includes(name)||(licenses&&/^licenses\/[A-Za-z0-9_.-]+\/(?:licen[cs]e|copying|notice)(?:\.[^/]+)?$/i.test(name)),"Unexpected archive entry: "+name);
  }
  for(const name of required)assert.ok(files[name],"Missing archive entry: "+name);
}
const extensionFiles=unzipSync(await readFile("dist/perch-mcp-firefox.xpi"));
archivePaths(extensionFiles,["background.js","compute-worker.js","content.js","manager.html","manager.js","manifest.json","THIRD_PARTY_NOTICES.md"],true);
const extensionManifest=JSON.parse(decode(extensionFiles["manifest.json"]!));
assert.equal(extensionManifest.manifest_version,2);
assert.equal(extensionManifest.version,release.version);
assert.equal(extensionManifest.browser_specific_settings.gecko.id,"perch-mcp@neb963.local");
assert.deepEqual(extensionManifest.background,{scripts:["background.js"],persistent:false});
assert.ok(extensionManifest.permissions.includes("<all_urls>"));
assert.deepEqual(extensionManifest.content_scripts[0].matches,["https://perchance.org/*"]);
assert.equal(extensionManifest.content_scripts[0].all_frames,false);
assert.equal(extensionManifest.options_ui.page,"manager.html");
assert.match(decode(extensionFiles["manager.html"]!),/<h2 id="activation-heading">Activate the extension<\/h2>/i);
assert.match(decode(extensionFiles["background.js"]!),/installPrivilegedExtensionServices/);
assert.ok(decode(extensionFiles["content.js"]!).includes(release.sourceCommit));
assert.ok(decode(extensionFiles["manager.js"]!).includes(release.sourceCommit));
assert.ok(extensionManifest.web_accessible_resources.includes("compute-worker.js"));
assert.match(extensionManifest.content_security_policy,/wasm-unsafe-eval/);
assert.doesNotMatch(extensionManifest.content_security_policy,/blob:|unsafe-eval(?!')/);
assert.match(decode(extensionFiles["content.js"]!),/PERCH_EXTENSION_BOOTSTRAP_V1/);
const cloud=unzipSync(await readFile("dist/perch-mcp-cloudflare.zip"));
archivePaths(cloud,["worker.mjs","wrangler.json","package.json","README.md",".dev.vars.example","THIRD_PARTY_NOTICES.md"],true);
const knowledge=unzipSync(await readFile("dist/perch-agent-knowledge.zip"));
const knowledgeManifest=JSON.parse(decode(knowledge["manifest.json"]!));
assert.equal(knowledgeManifest.contractVersion,2);
assert.equal(knowledgeManifest.sourceTree,release.sourceTree);
assert.equal(knowledgeManifest.packageVersion,release.version);
const expectedKnowledge=["START-HERE.md","AGENT-INSTRUCTIONS.md","TOOL-REFERENCE.md","tool-schemas.json","manifest.json","references/public-source-review.md","references/engineering.md","workflows/generator-development.md",...(await readdir("knowledge/skills")).map(name=>"skills/"+name+"/SKILL.md")];
archivePaths(knowledge,expectedKnowledge);
assert.equal(expectedKnowledge.filter(x=>x.startsWith("skills/")).length,11);
assert.equal(knowledgeManifest.entries.length,Object.keys(knowledge).length-1);
const knowledgeEntries=new Set<string>();
for(const item of knowledgeManifest.entries){
  assert.ok(item.path!=="manifest.json"&&!knowledgeEntries.has(item.path));
  knowledgeEntries.add(item.path);
  const bytes=knowledge[item.path]!;
  assert.ok(bytes);
  assert.equal(bytes.length,item.bytes);
  assert.equal(sha256(bytes),item.sha256);
  assert.deepEqual(bytes,new Uint8Array(await readFile("dist/perch-agent-knowledge/"+item.path)));
}
assert.deepEqual([...knowledgeEntries].sort(),expectedKnowledge.filter(x=>x!=="manifest.json").sort());
assert.deepEqual(await readFile("dist/perch-agent-knowledge/manifest.json"),Buffer.from(knowledge["manifest.json"]!));
assert.deepEqual(JSON.parse(decode(knowledge["tool-schemas.json"]!)).tools,JSON.parse(await readFile("tests/fixtures/mcp-wire-v2.json","utf8")).tools);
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

// Execute the actual static Worker bytes extracted from this verified XPI.
// This is a dedicated Node Worker integration probe, not packaged Firefox
// execution or proof of its CSP, compositor, or provider compatibility.
execFileSync(process.execPath,["--import","tsx","--test","tests/integration/execution-worker.test.ts"],{
  stdio:"inherit",env:{...process.env,PERCH_PACKAGED_XPI:"dist/perch-mcp-firefox.xpi"},timeout:120_000,
});
console.log(JSON.stringify({verifiedFiles:checked.size,sourceCommit:release.sourceCommit,sourceTree:release.sourceTree,
  bundledWorkerHealth:"PASS",packagedComputeWorkerIntegration:"PASS",packagedFirefox:"NOT_VERIFIED",artifacts:release.artifacts}));
