import { build } from "esbuild";
import { readFile, writeFile, mkdir, cp, readdir, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import ts from "typescript";
import { buildAgentKnowledge } from "./agent-knowledge.js";
import { buildFirefoxShell } from "./build-extension.js";
import { FIREFOX_EXTENSION_ID } from "../apps/extension/src/manifest.js";
import quickJSManifest from "../vendor/quickjs-emscripten/manifest.json";
await rm("dist", { recursive: true, force: true });
await mkdir("dist", { recursive: true });
const packageInfo = JSON.parse(await readFile("package.json", "utf8"));
await buildFirefoxShell(packageInfo.version);
await build({
  entryPoints: ["apps/gateway/src/index.ts"],
  bundle: true,
  outfile: "dist/cloudflare/worker.mjs",
  define: {__PERCH_GATEWAY_BUILD_COMMIT__:JSON.stringify(execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim())},
  format: "esm",
  platform: "neutral",
  target: "es2022",
  external: ["node:*", "cloudflare:*"],
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["browser", "module", "main"],
  legalComments: "inline",
});
const parsedConfig = ts.parseConfigFileTextToJson(
  "wrangler.jsonc",
  await readFile("apps/gateway/wrangler.jsonc", "utf8"),
);
if (parsedConfig.error) throw new Error("Invalid gateway configuration.");
const sourceConfig = parsedConfig.config;
sourceConfig.main = "worker.mjs";
sourceConfig.$schema = undefined;
await writeFile(
  "dist/cloudflare/wrangler.json",
  JSON.stringify(sourceConfig, null, 2) + "\n",
);
await writeFile(
  "dist/cloudflare/package.json",
  JSON.stringify(
    {
      name: "perch-mcp-gateway",
      private: true,
      type: "module",
      scripts: { deploy: "wrangler deploy", dev: "wrangler dev" },
      devDependencies: {
        wrangler: JSON.parse(await readFile("package.json", "utf8"))
          .devDependencies.wrangler,
      },
    },
    null,
    2,
  ) + "\n",
);
await writeFile("dist/cloudflare/README.md", `# Perch MCP gateway\n\nSee the [operator guide](https://github.com/Neb963/perch-mcp-userscript/blob/${execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim()}/docs/OPERATOR.md) for this exact source revision. This offline candidate is not deployment authorization.\n`);
await cp("apps/gateway/.dev.vars.example", "dist/cloudflare/.dev.vars.example");
const sourceTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {encoding:"utf8"}).trim();
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], {encoding:"utf8"}).trim();
const sourceDirty = execFileSync("git", ["status", "--porcelain"], {encoding:"utf8"}).trim().length > 0;
await buildAgentKnowledge("dist", packageInfo.version, sourceTree);
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const inventory: string[] = [
  "# Third-party dependency inventory",
  "",
  "Includes runtime and build/test dependencies; upstream license texts are retained below. Source dependency versions are pinned by package-lock.json.",
  "The standalone Firefox archive includes Perch's pinned QuickJS browser build and its notices under licenses/perch-quickjs.",
  "",
];
for (const [path, info] of Object.entries(lock.packages) as [
  string,
  { version?: string; license?: string; name?: string },
][]) {
  if (!path.startsWith("node_modules/") || !info.version) continue;
  const name = info.name ?? path.split("node_modules/").at(-1)!;
  inventory.push(
    `- ${name}@${info.version}: ${info.license ?? "see upstream package"}`,
  );
  let names: string[];
  try {
    names = await readdir(path);
  } catch {
    continue;
  }
  for (const file of names.filter((n) =>
    /^(?:licen[cs]e|copying|notice)(?:\.|$)/i.test(n),
  )) {
    try {
      const content = await readFile(path + "/" + file);
      const folder =
        "dist/licenses/" +
        name.replace(/[^A-Za-z0-9._-]/g, "_") +
        "-" +
        info.version;
      await mkdir(folder, { recursive: true });
      await writeFile(folder + "/" + file, content);
    } catch {
      /* Directories are not license text. */
    }
  }
}
await writeFile("dist/THIRD_PARTY_NOTICES.md", inventory.join("\n") + "\n");
await cp("dist/licenses", "dist/cloudflare/licenses", { recursive: true });
await cp(
  "dist/THIRD_PARTY_NOTICES.md",
  "dist/cloudflare/THIRD_PARTY_NOTICES.md",
);

const zipOptions = {
  level: 9 as const,
  mtime: new Date("2000-01-01T00:00:00Z"),
};
async function collect(path: string, prefix = ""): Promise<Record<string, Uint8Array>> {
  const entries: Record<string, Uint8Array> = {};
  for (const item of (await readdir(path, { withFileTypes: true })).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
    const rel = prefix + item.name;
    if (item.isDirectory()) Object.assign(entries, await collect(`${path}/${item.name}`, rel + "/"));
    else if (item.isFile()) entries[rel] = await readFile(`${path}/${item.name}`);
    else throw new Error("Unexpected artifact entry: " + rel);
  }
  return entries;
}
const cloud = await collect("dist/cloudflare");
await writeFile("dist/perch-mcp-cloudflare.zip", zipSync(cloud, zipOptions));
// Include dependency notices with the standalone installable XPI as well.
const xpi = await collect("dist/firefox");
xpi["THIRD_PARTY_NOTICES.md"] = await readFile("dist/THIRD_PARTY_NOTICES.md");
Object.assign(xpi, await collect("dist/licenses", "licenses/"));
for (const name of ["LICENSE.quickjs", "LICENSE.quickjs-emscripten", "LICENSE.emscripten", "LICENSE.musl"])
  xpi[`licenses/perch-quickjs/${name}`] = await readFile(`vendor/quickjs-emscripten/${name}`);
await writeFile("dist/perch-mcp-firefox.xpi", zipSync(xpi, zipOptions));
await rm("dist/firefox", {recursive:true, force:true});
await rm("dist/cloudflare", {recursive:true, force:true});
await rm("dist/licenses", {recursive:true, force:true});
await rm("dist/THIRD_PARTY_NOTICES.md");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const packages = ["perch-mcp-firefox.xpi","perch-mcp-cloudflare.zip","perch-agent-knowledge.zip"];
const artifacts = await Promise.all(packages.map(async path=>{
  const bytes=await readFile("dist/"+path);
  return {path,bytes:bytes.length,sha256:sha256(bytes)};
}));
const release = {
  classification:"offline-candidate",
  firefoxExtension:{id:FIREFOX_EXTENSION_ID,operatorAccepted:false},
  version:packageInfo.version, sourceCommit,sourceTree,sourceDirty,contractVersion:2,
  workerVersion:/export const VERSION = "([0-9.]+)"/.exec(await readFile("apps/gateway/src/common.ts","utf8"))?.[1],
  protocolVersions:["2026-07-28","2025-11-25","2025-06-18","2025-03-26"],
  specSha256:sha256(await readFile("SPEC.md")),
  wireFixtureSha256:sha256(await readFile("tests/fixtures/mcp-wire-v2.json")),
  artifacts,
  dependencies:packageInfo.dependencies,
  firefoxComputeEngine:quickJSManifest,
};
await writeFile("dist/RELEASE.json",JSON.stringify(release,null,2)+"\n");
const all = await collect("dist");
const sums=Object.keys(all).sort().map(name=>sha256(all[name]!)+"  "+name);
await writeFile("dist/SHA256SUMS.txt",sums.join("\n")+"\n");
console.log(JSON.stringify({sourceCommit,sourceTree,artifacts}));
