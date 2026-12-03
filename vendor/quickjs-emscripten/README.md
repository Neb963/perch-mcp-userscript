# Pinned QuickJS browser engine

The Firefox compute Worker uses the QuickJS and Emscripten versions in [manifest.json](manifest.json). The reviewed [native patch](perch-quickjs.patch) restores aggregate allocation accounting in the WASM engine. It also makes scoped memory exhaustion fatal and disables guest dynamic compilation before user code runs. The trusted host can still compile a supplied program and load explicitly pinned modules. Existing unscoped contexts retain their dynamic compilation intrinsics.

The normal release build is offline. It verifies the native patch and module digests before bundling the static Worker and records the engine provenance in `RELEASE.json`.

## Reproduce the module

Use Linux x86-64, Node 22, GNU make, GNU patch and the Emscripten SDK listed in `manifest.json`. Obtain source archives for the two pinned commits and verify their SHA-256 digests before extracting them. Extract each archive into its own scratch directory. Use the SDK's `install 5.0.1` and `activate --embedded 5.0.1` commands, then source its `emsdk_env.sh`. The `--embedded` flag keeps SDK configuration in the scratch SDK directory.

From the Perch repository root, set `quickjs_source` to the absolute path of the extracted quickjs-emscripten source and `scratch` to an empty writable directory. Run the following to apply the patch, install the locked generator tooling and compare the rebuilt browser module byte for byte.

```bash
set -euo pipefail
vendor_dir="$PWD/vendor/quickjs-emscripten"
patch --batch --forward --fuzz=0 -p1 -d "$quickjs_source" < "$vendor_dir/perch-quickjs.patch"
cp "$vendor_dir/package.json" "$vendor_dir/package-lock.json" "$scratch/"
npm ci --prefix "$scratch" --ignore-scripts
ln -s "$scratch/node_modules" "$quickjs_source/node_modules"
variant_dir="$quickjs_source/packages/variant-quickjs-singlefile-browser-release-sync"
make -C "$variant_dir" BROWSER
cmp "$variant_dir/dist/emscripten-module.browser.mjs" "$vendor_dir/emscripten-module.browser.mjs"
```

When reviewing a change, regenerate the manifest digests from the verified inputs and run the local conformance launcher on the resulting XPI. The review should include an aggregate heap test through the packaged Worker, a scoped guest compilation check and a host-pinned module check.
