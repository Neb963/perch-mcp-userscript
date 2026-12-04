import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { zipSync } from "fflate";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { releaseZipOptions } from "./release-zip-options.js";
import { createFirefoxManifest } from "../apps/extension/src/manifest.js";
import quickJSManifest from "../vendor/quickjs-emscripten/manifest.json";

/** Deterministic owner-gated XPI candidate; NOT owner-accepted. */
export async function buildFirefoxShell(version: string): Promise<void> {
  const directory = "dist/firefox";
  const exactCommit=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
  if(!/^[0-9a-f]{40}$/.test(exactCommit))throw new Error("Cannot establish XPI source commit.");
  for (const [file, expected] of [
    ["emscripten-module.browser.mjs", quickJSManifest.moduleSha256],
    ["perch-quickjs.patch", quickJSManifest.patchSha256],
  ]) {
    const bytes = await readFile(`vendor/quickjs-emscripten/${file}`);
    if (createHash("sha256").update(bytes).digest("hex") !== expected)
      throw new Error(`Pinned QuickJS input failed verification: ${file}`);
  }
  await mkdir(directory, { recursive: true });
  for (const entry of ["background", "content", "manager"] as const) {
    await build({
      entryPoints: ["apps/extension/src/" + entry + ".ts"],
      bundle: true,
      outfile: directory + "/" + entry + ".js",
      format: "iife",
      platform: "browser",
      target: "firefox153",
      legalComments: "none",
      define: {
        __COMPUTE_WORKER_SOURCE__: '""',
        __PERCH_RELEASE_COMMIT__: JSON.stringify(exactCommit),
        // The single-file engine embeds its WASM and uses no module-relative URLs.
        "import.meta.url": '""',
      },
    });
  }
  // Run QuickJS in an extension-origin static Worker. No Blob-worker CSP
  // exception and no duplicate embedded worker source in content.js.
  await build({
    entryPoints:["apps/extension/src/compute-worker.ts"],
    bundle:true,
    outfile:directory+"/compute-worker.js",
    format:"iife",
    platform:"browser",
    target:"firefox153",
    legalComments:"none",
    define: {"import.meta.url": '""'},
  });
  await writeFile(
    directory + "/manifest.json",
    JSON.stringify(createFirefoxManifest(version), null, 2) + "\n",
  );
  await writeFile(directory + "/manager.html",
    await readFile("apps/extension/manager.html"));
  const entries: Record<string, Uint8Array> = {};
  for (const name of ["background.js", "content.js", "compute-worker.js", "manager.js", "manager.html", "manifest.json"]) {
    entries[name] = await readFile(directory + "/" + name);
  }
  await writeFile("dist/perch-mcp-firefox.xpi",
    zipSync(entries, releaseZipOptions));
}
